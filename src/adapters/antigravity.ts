import { createWriteStream } from "node:fs";
import { appendFile, lstat, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import type { DockerImageIdentity } from "../runner/docker.js";
import type { HarnessExecutionSettings } from "../results/schema.js";
import { parseCompletionFromText } from "./completion.js";
import { readCliOption, requireEffort } from "./effort.js";
import { ensureComposedAgentImage, resolveHarnessCliVersion } from "./harness-images.js";
import {
  createSecretRedactingTransform,
  registerCredentialText,
  sanitizeDirectory,
  type SecretRegistry,
} from "./secrets.js";
import { archiveHarnessSessions } from "./session-archive.js";
import {
  cloneCredentialHome,
  createHarnessHomeSeed,
  credentialFilePath,
  type HarnessHomeSeed,
} from "./harness-home.js";
import {
  collectAuthEnv,
  collectSecretValues,
  launchHarness,
  toLaunchNetwork,
  waitForLaunchExit,
  type ConfigMount,
  type LaunchExit,
} from "./launch.js";
import type {
  AdapterRunInput,
  AdapterRunResult,
  DescribeContext,
  ExitReason,
  HarnessAdapter,
} from "./types.js";

// Where the per-run home (agy's $HOME) is mounted inside the agent container.
const CONTAINER_ANTIGRAVITY_HOME = "/harness-antigravity-home";
const DEFAULT_MODEL = "gemini-4-argon";
// `agy --effort`. agy rejects a level the model lacks (Gemini 4 Argon offers
// low, medium and high), so the model, not the adapter, narrows this set.
const ANTIGRAVITY_EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;
// The token file's JSON, for workers that receive only an env file (cloud runs).
// It is written into the run home and never forwarded to the CLI.
export const ANTIGRAVITY_TOKEN_ENV = "METABENCH_ANTIGRAVITY_OAUTH_TOKEN";
// Declared on a profile's authEnv. agy uses it only when settings.json sets
// modelProvider to gemini; the variable alone leaves the CLI on the account login.
export const ANTIGRAVITY_API_KEY_ENV = "GEMINI_API_KEY";
const CARBON_API_MODEL = "gemini-4-carbon";
// Flags the adapter sets, or that cannot work for one headless containerized
// run. Never --print-timeout: on expiry agy exits 0 with a SUCCESS result and
// zero usage; Metabench enforces the deadline itself.
const ADAPTER_OWNED_FLAGS = new Set([
  "p",
  "print",
  "prompt",
  "output-format",
  "input-format",
  "log-file",
  "print-timeout",
  "sandbox",
  "conversation",
  "c",
  "continue",
  "i",
  "prompt-interactive",
  "model",
]);
// agy's own wording for a missing or revoked login. It says "timed out", which
// consumers read as the agent time limit, so it is reported reworded.
const AUTH_RESULT_ERROR = "authentication failed or timed out";
// Account-level failures the CLI prints; surfaced so a quota or login failure
// is distinguishable from a model failure.
const ACCOUNT_FAILURES = [
  "You have exhausted your quota on this model.",
  "Your AI credits balance is too low to continue.",
  "Authentication expired. Please log back in.",
];
// agy rewrites its token file on each access-token refresh (about hourly), so
// polling this often sees every version while it is on disk.
const TOKEN_POLL_MS = 10_000;

export interface AntigravityAdapterOptions {
  model?: string;
  binPath?: string;
  extraArgs?: string[];
  env?: NodeJS.ProcessEnv;
  // Reusable operator-managed agy app data dir holding antigravity-oauth-token.
  homeDir?: string;
  // Overrides the harness name in results (e.g. a configured variant).
  name?: string;
  // Additional environment variables forwarded without placing their values in argv.
  authEnv?: string[];
  // How often the run's token file is re-registered while agy runs; injected by tests.
  tokenPollMs?: number;
}

// Whether a token file carries the refresh token agy needs to mint access
// tokens headlessly; without one it waits 60s for a browser login, then fails.
export function antigravityTokenHasRefreshToken(text: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return false;
  }
  const token = isRecord(parsed) ? parsed.token : undefined;
  return isRecord(token) && typeof token.refresh_token === "string" && token.refresh_token.trim().length > 0;
}

// A drained HTTP/2 connection is the server leaving, not the agent finishing.
// Resume the same conversation a few times before accepting the cut.
const MAX_CONNECTION_RESUMES = 3;
export const ANTIGRAVITY_RESUME_PROMPT =
  "The previous turn was interrupted because the model connection closed. Continue the same task from the files already in this workspace. Do not start over.";

export function antigravityConnectionDrain(error: string | undefined): boolean {
  return typeof error === "string" && /server sent GOAWAY|server_shutting_down|the stream was interrupted/i.test(error);
}

// agy injects these continuation prompts into the conversation when an earlier
// turn hits a transient stream drop or output-token cutoff, then lets the agent
// keep going. At exit agy still stamps that historical prompt onto
// result.status="ERROR" / result.error even when the agent recovered and
// finished with a complete final response.
export function antigravityRetryPromptError(error: string | undefined): boolean {
  if (typeof error !== "string") return false;
  return (
    /the stream was interrupted\.\s*please continue/i.test(error) ||
    /exceeded the output token limit/i.test(error)
  );
}

// Headless argv. The CLI log names the account, so it is written into the run
// home (removed after the run) rather than the persisted logs.
export function antigravityArgs(
  prompt: string,
  model: string,
  logFile: string,
  extraArgs: readonly string[] = [],
  conversationId?: string,
): string[] {
  return [
    "-p",
    prompt,
    "--output-format",
    "stream-json",
    // Approves every tool call; the container is the sandbox.
    "--dangerously-skip-permissions",
    "--disable-slash-commands",
    "--model",
    model,
    "--log-file",
    logFile,
    ...(conversationId ? ["--conversation", conversationId] : []),
    ...extraArgs,
  ];
}

// agy keeps all state under $HOME/.gemini, so HOME is the per-run home.
export function antigravityRunEnvironment(home: string): Record<string, string> {
  return {
    HOME: home,
    // Only the string "true" disables the background self-updater.
    AGY_CLI_DISABLE_AUTO_UPDATE: "true",
    FORCE_COLOR: "0",
    NO_COLOR: "1",
    CI: "1",
  };
}

// agy 1.5.8 added Carbon and Hydrogen to the API-key catalog. Neon and Helium
// are still registered here: the 1.5.11 catalog does not add them, and agy
// 1.6.1 API-key mode still omits Helium. A custom model whose provider is the
// Gemini Developer API selects Carbon, Hydrogen, Neon or Helium on that key.
// The map key is the --model id. modelName is the API model id.
const API_KEY_CUSTOM_MODELS = [CARBON_API_MODEL, "gemini-4-hydrogen", "gemini-4-neon", "gemini-4-helium", "gemini-helium"];

export function antigravityApiKeySettings(model: string, effort: string | undefined): {
  modelProvider: "gemini";
  customModelsConfig?: {
    customModels: Record<string, { apiProvider: string; modelName: string; thinkingLevel: string }>;
  };
} {
  const id = model.trim();
  const settings: {
    modelProvider: "gemini";
    customModelsConfig?: {
      customModels: Record<string, { apiProvider: string; modelName: string; thinkingLevel: string }>;
    };
  } = { modelProvider: "gemini" };
  const apiModel = API_KEY_CUSTOM_MODELS.find((candidate) => id === candidate || id.startsWith(`${candidate}-`));
  if (!apiModel) return settings;
  const thinkingLevel = effort === "low" || effort === "medium" || effort === "high" ? effort : "high";
  settings.customModelsConfig = {
    customModels: {
      [id]: {
        apiProvider: "API_PROVIDER_GOOGLE_GEMINI",
        modelName: apiModel,
        thinkingLevel,
      },
    },
  };
  return settings;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isUsageCount(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

// The run home registers only the token file it was seeded with and the one
// left at cleanup. Re-reading the file while agy runs also registers every
// version in between, so a token the agent printed from an overwritten version
// is redacted from the transcript, the stderr log and the workspace.
function trackTokenVersions(path: string, secrets: SecretRegistry, intervalMs: number): () => Promise<void> {
  let seen: string | undefined;
  let polling = Promise.resolve();
  const poll = async (): Promise<void> => {
    try {
      if (!(await lstat(path)).isFile()) return;
      const raw = await readFile(path, "utf8");
      // A file read mid-rewrite is not whole JSON yet; the next poll reads it whole.
      if (raw === seen || !antigravityTokenHasRefreshToken(raw)) return;
      registerCredentialText(secrets, raw, basename(path));
      seen = raw;
    } catch {
      // Cleanup inspects the final file again and fails the run if it cannot.
    }
  };
  const timer = setInterval(() => { polling = polling.then(poll); }, intervalMs);
  timer.unref();
  return async () => {
    clearInterval(timer);
    await polling;
  };
}

export interface AntigravityUsage {
  tokensIn: number;
  tokensOut: number;
  cacheReadTokens: number;
}

export interface AntigravityStreamSummary {
  finalMessage?: string;
  modelId?: string;
  // True once the terminal result event arrived; a killed run never writes one.
  resultSeen: boolean;
  isError: boolean;
  status?: string;
  error?: string;
  // Present when result.status="ERROR" carries only a stale internal retry prompt
  // after the final agent_response completed with a full result.response.
  recoveredError?: string;
  conversationId?: string;
  usage: AntigravityUsage;
  // False when usage was summed from finished steps instead of the result total.
  usageComplete: boolean;
}

// input_tokens excludes cache reads (reported separately) and output_tokens
// already includes thinking_tokens.
function readUsage(value: unknown): AntigravityUsage | undefined {
  if (!isRecord(value) || !isUsageCount(value.input_tokens) || !isUsageCount(value.output_tokens)) return undefined;
  if (value.cache_read_tokens !== undefined && !isUsageCount(value.cache_read_tokens)) return undefined;
  return {
    tokensIn: value.input_tokens,
    tokensOut: value.output_tokens,
    cacheReadTokens: value.cache_read_tokens ?? 0,
  };
}

// The stream-json stdout: one {"event":"<type>","<type>":{...}} object per line.
// result.usage is the run total; each DONE agent_response step carries one
// model call's usage, which stands in when a cut-short run wrote no result.
export function parseAntigravityStream(text: string): AntigravityStreamSummary {
  let modelId: string | undefined;
  let conversationId: string | undefined;
  let result: Record<string, unknown> | undefined;
  const rememberConversation = (value: unknown): void => {
    if (conversationId === undefined && typeof value === "string" && value.trim() !== "") conversationId = value;
  };
  const stepUsage = new Map<number | string, AntigravityUsage>();
  const responseText = new Map<number | string, string>();
  let lastResponseStep: number | string | undefined;
  let lastStepDoneAgentResponse = false;
  let unindexedSteps = 0;

  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch {
      // A truncated last line (killed run) must not drop the records before it.
      continue;
    }
    if (!isRecord(record) || typeof record.event !== "string") continue;
    rememberConversation(record.conversation_id);
    const payload = record[record.event];
    if (!isRecord(payload)) continue;
    rememberConversation(payload.conversation_id);
    if (record.event === "init") {
      if (typeof payload.model === "string" && payload.model.length > 0) modelId = payload.model;
    } else if (record.event === "step_update") {
      lastStepDoneAgentResponse = payload.step_type === "agent_response" && payload.state === "DONE";
      if (payload.step_type === "agent_response") {
        // A step is re-sent as it progresses; usage is deduplicated by step index.
        const step = typeof payload.step_index === "number" ? payload.step_index : undefined;
        if (typeof payload.text_delta === "string") {
          const key = step ?? "unindexed";
          responseText.set(key, (responseText.get(key) ?? "") + payload.text_delta);
          lastResponseStep = key;
        }
        const usage = payload.state === "DONE" ? readUsage(payload.usage) : undefined;
        if (usage) stepUsage.set(step ?? `unindexed-${unindexedSteps++}`, usage);
      }
    } else if (record.event === "result") {
      result = payload;
    }
  }

  const resultUsage = readUsage(result?.usage);
  const usage = resultUsage ?? { tokensIn: 0, tokensOut: 0, cacheReadTokens: 0 };
  if (!resultUsage) {
    for (const step of stepUsage.values()) {
      usage.tokensIn += step.tokensIn;
      usage.tokensOut += step.tokensOut;
      usage.cacheReadTokens += step.cacheReadTokens;
    }
  }
  const status = typeof result?.status === "string" ? result.status : undefined;
  const error = typeof result?.error === "string" && result.error.length > 0 ? result.error : undefined;
  const response = typeof result?.response === "string" && result.response.length > 0 ? result.response : undefined;
  const finalMessage = response ?? (lastResponseStep !== undefined ? responseText.get(lastResponseStep) : undefined);
  const recoveredError =
    result !== undefined &&
    status !== "SUCCESS" &&
    response !== undefined &&
    lastStepDoneAgentResponse &&
    antigravityRetryPromptError(error)
      ? error
      : undefined;
  return {
    ...(finalMessage ? { finalMessage } : {}),
    ...(modelId ? { modelId } : {}),
    resultSeen: result !== undefined,
    isError: result !== undefined && status !== "SUCCESS",
    ...(status ? { status } : {}),
    ...(error ? { error } : {}),
    ...(recoveredError ? { recoveredError } : {}),
    ...(conversationId ? { conversationId } : {}),
    usage,
    usageComplete: resultUsage !== undefined,
  };
}

// True when agy's terminal result carries only a stale internal retry prompt
// after the agent recovered, finished its final agent_response with a valid
// completion contract, and no fatal auth/quota/API/timeout error occurred.
export function antigravityRecoveredFromRetry(
  stderr: string,
  stream: AntigravityStreamSummary,
  exitCode: number | null,
  hasValidContract: boolean,
): boolean {
  if (!stream.recoveredError || !stream.usageComplete || !hasValidContract) return false;
  if (exitCode === null) return false;
  const resultError = stream.error ?? "";
  if (stderr.includes("Authentication required") || resultError.includes(AUTH_RESULT_ERROR)) return false;
  if (ACCOUNT_FAILURES.some((message) => stderr.includes(message) || resultError.includes(message))) return false;
  for (const line of stderr.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith("AGY_ERROR:") || trimmed.startsWith("[agy] print timeout")) return false;
  }
  return true;
}

// Claim errors for a run that did not end cleanly: login, quota and API
// failures from stderr, then the result status or exit code.
export function antigravityRunErrors(
  stderr: string,
  stream: AntigravityStreamSummary,
  exitCode: number | null,
): string[] {
  const errors = new Set<string>();
  const resultError = stream.error ?? "";
  if (stderr.includes("Authentication required") || resultError.includes(AUTH_RESULT_ERROR)) {
    errors.add("[antigravity] authentication failed: agy has no usable OAuth login and requested an interactive one");
  }
  for (const message of ACCOUNT_FAILURES) {
    if (stderr.includes(message) || resultError.includes(message)) errors.add(`[antigravity] ${message}`);
  }
  for (const line of stderr.split(/\r?\n/)) {
    const trimmed = line.trim();
    // Model or agent API failure (exit 3): status, codes, retryability, error id.
    if (trimmed.startsWith("AGY_ERROR:")) errors.add(`[antigravity] ${trimmed}`);
    // Only reachable with --print-timeout, which the adapter never passes.
    if (trimmed.startsWith("[agy] print timeout")) errors.add(`[antigravity] ${trimmed}`);
  }
  if (stream.isError) {
    if (!resultError.includes(AUTH_RESULT_ERROR)) {
      errors.add(`[antigravity] agy run ${stream.status ?? "ended without a status"}${resultError ? `: ${resultError}` : ""}`);
    }
  } else if (exitCode !== null && exitCode !== 0) {
    errors.add(`[antigravity] agy exited with code ${exitCode}`);
  }
  return [...errors];
}

export class AntigravityAdapter implements HarnessAdapter {
  readonly name: string;
  private version: string | undefined;
  private homeSeed: HarnessHomeSeed | undefined;
  private setupPromise: Promise<void> | undefined;
  private setupContainerized: boolean | undefined;
  private harnessImage: DockerImageIdentity | undefined;

  constructor(private readonly opts: AntigravityAdapterOptions = {}) {
    this.name = opts.name ?? "antigravity";
    const owned = opts.extraArgs
      ?.map((arg) => /^--?([^=]+)/.exec(arg)?.[1])
      .find((flag) => flag !== undefined && ADAPTER_OWNED_FLAGS.has(flag));
    if (owned) {
      throw new Error(
        `[${this.name}] extraArgs must not set ${owned.length > 1 ? "--" : "-"}${owned}; ` +
          "the adapter owns the headless prompt, output, model, log and session flags",
      );
    }
    void this.settings;
  }

  get settings(): HarnessExecutionSettings {
    const effort = readCliOption(this.opts.extraArgs, "--effort", this.name);
    return { effort: requireEffort(effort, ANTIGRAVITY_EFFORT_LEVELS, this.name) };
  }

  private sourceEnv(): NodeJS.ProcessEnv {
    return this.opts.env ?? process.env;
  }

  // A profile that declares GEMINI_API_KEY bills that key and does not use the
  // subscription token, even when the token is also present in the environment.
  private usesGeminiApiKey(): boolean {
    return this.opts.authEnv?.includes(ANTIGRAVITY_API_KEY_ENV) ?? false;
  }

  private bin(): string {
    return this.opts.binPath ?? this.sourceEnv().METABENCH_ANTIGRAVITY_BIN ?? "agy";
  }

  private configuredModel(): string {
    return this.opts.model ?? this.sourceEnv().METABENCH_ANTIGRAVITY_MODEL ?? DEFAULT_MODEL;
  }

  async describe(ctx?: DescribeContext): Promise<{ version: string }> {
    void this.settings;
    const containerize = !!ctx?.network && (ctx.network.mode !== "open" || !!ctx.network.sandbox);
    if (containerize && !this.harnessImage) {
      if (!ctx?.agentImage) {
        throw new Error(
          "[antigravity] containerized run requires the benchmark agent-stage image " +
            "(DescribeContext.agentImage) to compose the agent image",
        );
      }
      this.harnessImage = await ensureComposedAgentImage(
        this.name,
        ctx.agentImage,
        this.sourceEnv(),
        ctx.benchmarkSlug ?? "",
      );
    }
    this.version ??= resolveHarnessCliVersion(this.name, this.sourceEnv());
    await this.ensureSetup(containerize);
    return { version: this.version };
  }

  private ensureSetup(containerize: boolean): Promise<void> {
    if (this.setupPromise && this.setupContainerized !== containerize) {
      return Promise.reject(new Error("[antigravity] setup execution mode changed after initialization"));
    }
    this.setupContainerized = containerize;
    this.setupPromise ??= this.prepareHome(containerize);
    return this.setupPromise;
  }

  private async prepareHome(containerize: boolean): Promise<void> {
    const env = this.sourceEnv();
    const apiKeyMode = this.usesGeminiApiKey();
    if (apiKeyMode && !env[ANTIGRAVITY_API_KEY_ENV]?.trim()) {
      throw new Error(
        `[antigravity] ${ANTIGRAVITY_API_KEY_ENV} is required for this profile and is empty`,
      );
    }
    // The env token wins: a cloud worker receives only the env file. The error
    // never quotes the value (JSON.parse messages would). API-key profiles
    // ignore it so a subscription login in the same file cannot spend quota.
    const envToken = apiKeyMode ? undefined : env[ANTIGRAVITY_TOKEN_ENV]?.trim();
    if (envToken && !antigravityTokenHasRefreshToken(envToken)) {
      throw new Error(
        `[antigravity] ${ANTIGRAVITY_TOKEN_ENV} must hold the antigravity-oauth-token JSON ` +
          "with a non-empty token.refresh_token",
      );
    }
    const operatorDir = apiKeyMode ? undefined : this.opts.homeDir ?? env.METABENCH_ANTIGRAVITY_HOME;
    const seed = await createHarnessHomeSeed("antigravity", {
      ...(operatorDir ? { sourceHome: operatorDir } : {}),
      env,
      copyAuth: !envToken && !apiKeyMode,
    });
    try {
      if (apiKeyMode) {
        const settingsPath = join(seed.path, ".gemini", "antigravity-cli", "settings.json");
        await mkdir(dirname(settingsPath), { recursive: true, mode: 0o700 });
        const settings = antigravityApiKeySettings(this.configuredModel(), this.settings.effort);
        await writeFile(settingsPath, `${JSON.stringify(settings, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
        process.stderr.write("[antigravity] setup: Gemini API key\n");
      }
      const tokenPath = credentialFilePath("antigravity", seed.path);
      let hasFileAuth = seed.copiedAuth;
      if (envToken) {
        // Writable: agy rewrites the file when it refreshes the access token.
        await mkdir(dirname(tokenPath), { recursive: true, mode: 0o700 });
        await writeFile(tokenPath, envToken, { encoding: "utf8", mode: 0o600 });
        process.stderr.write(`[antigravity] setup: credentials from ${ANTIGRAVITY_TOKEN_ENV}\n`);
      } else if (hasFileAuth && !antigravityTokenHasRefreshToken(await readFile(tokenPath, "utf8"))) {
        await rm(tokenPath, { force: true });
        hasFileAuth = false;
        process.stderr.write("[antigravity] setup: ignoring antigravity-oauth-token without a refresh token\n");
      } else if (hasFileAuth) {
        process.stderr.write("[antigravity] setup: credentials from antigravity-oauth-token\n");
      }
      if (containerize && !apiKeyMode && !envToken && !hasFileAuth) {
        throw new Error(
          `[antigravity] no Antigravity CLI login found. Set ${ANTIGRAVITY_TOKEN_ENV} to the JSON of an ` +
            "antigravity-oauth-token file, or provide that file via METABENCH_ANTIGRAVITY_HOME or " +
            "~/.gemini/antigravity-cli (log in once with `agy`).",
        );
      }
      this.homeSeed = seed;
    } catch (error) {
      await seed.cleanup();
      throw error;
    }
  }

  async run(input: AdapterRunInput): Promise<AdapterRunResult> {
    void this.settings;
    const containerize = !!input.network?.containerize;
    await this.ensureSetup(containerize);

    const modelId = this.configuredModel().trim();
    const transcriptPath = join(input.env.logDir, "transcript.ndjson");
    const stderrPath = join(input.env.logDir, "antigravity.stderr.log");
    await mkdir(dirname(transcriptPath), { recursive: true });

    // agy authenticates only from the token file in its home, so no built-in
    // auth env is forwarded; the env token value is registered for redaction.
    const secretEnv = collectAuthEnv(this.name, this.sourceEnv(), this.opts.authEnv);
    input.secrets.addMany(collectSecretValues(this.name, this.sourceEnv(), this.opts.authEnv));
    if (!this.homeSeed) throw new Error("[antigravity] setup did not prepare a home");
    const runHome = await cloneCredentialHome(this.homeSeed.path, "antigravity", "antigravity", input.secrets);
    const configMounts: ConfigMount[] = containerize
      ? [{ hostDir: runHome.path, containerDir: CONTAINER_ANTIGRAVITY_HOME }]
      : [];
    const home = containerize ? CONTAINER_ANTIGRAVITY_HOME : runHome.path;
    const env = antigravityRunEnvironment(home);
    // Open launches inherit process.env; the token env never reaches the CLI.
    if (!containerize) env[ANTIGRAVITY_TOKEN_ENV] = "";
    let sessionsPath: string | undefined;
    let containerImage: DockerImageIdentity | undefined;
    const start = process.hrtime.bigint();
    const stdoutParts: string[] = [];
    const usage = { tokensIn: 0, tokensOut: 0, cacheReadTokens: 0 };
    let usageComplete = true;
    let resumes = 0;
    let conversationId: string | undefined;
    let stream = parseAntigravityStream("");
    let launchExit: LaunchExit = { code: null };
    let stderrCaptured = "";
    let timedOut = false;
    let printTimedOut = false;

    try {
      for (;;) {
        const elapsedMs = Number(process.hrtime.bigint() - start) / 1e6;
        const budget = input.env.agentTimeoutMs;
        const remaining = budget === undefined ? undefined : budget - elapsedMs;
        if (resumes > 0 && remaining !== undefined && remaining <= 0) {
          timedOut = true;
          break;
        }
        const prompt = conversationId ? ANTIGRAVITY_RESUME_PROMPT : input.prompt;
        const args = antigravityArgs(prompt, modelId, `${home}/agy.log`, this.opts.extraArgs, conversationId);
        const handle = await launchHarness({
          bin: containerize ? "agy" : this.bin(),
          args,
          env,
          ...(Object.keys(secretEnv).length ? { secretEnv } : {}),
          workspaceDir: input.workspaceDir,
          network: toLaunchNetwork(input.network),
          ...(this.harnessImage ? { image: this.harnessImage } : {}),
          ...(configMounts.length ? { configMounts } : {}),
          cleanup: async () => {
            // Keep the run home: a connection drain resumes this conversation.
            sessionsPath = await archiveHarnessSessions({
              sources: [{
                srcDir: join(runHome.path, ".gemini", "antigravity-cli", "brain"),
                boundRoot: runHome.path,
                destSubdir: "brain",
              }],
              destRoot: join(input.env.logDir, "sessions"),
              secrets: input.secrets,
              credentialFile: credentialFilePath("antigravity", runHome.path),
            });
          },
        });
        if (handle.containerImage) containerImage = handle.containerImage;
        handle.stdin.end();

        const transcript = createWriteStream(transcriptPath, { flags: "a" });
        let stdoutCaptured = "";
        handle.stdout.on("data", (chunk: Buffer) => {
          stdoutCaptured += chunk.toString("utf8");
        });
        // A credential may span arbitrary stdout chunks. Keep the overlap in the
        // shared transform so live transcripts never expose a split known token.
        let transcriptError: unknown;
        const transcriptDone = pipeline(handle.stdout, createSecretRedactingTransform(input.secrets), transcript)
          .catch((error: unknown) => { transcriptError = error; });
        stderrCaptured = "";
        handle.stderr.on("data", (chunk: Buffer) => {
          stderrCaptured += chunk.toString("utf8");
        });

        const stopTokenTracking = trackTokenVersions(
          credentialFilePath("antigravity", runHome.path),
          input.secrets,
          this.opts.tokenPollMs ?? TOKEN_POLL_MS,
        );
        try {
          launchExit = await waitForLaunchExit(handle, remaining === undefined ? budget : Math.max(1, remaining));
        } finally {
          await stopTokenTracking();
          await transcriptDone;
          if (sessionsPath) await sanitizeDirectory(sessionsPath, input.secrets);
        }
        if (transcriptError) throw transcriptError;
        if (launchExit.spawnError) stderrCaptured += `\nspawn error: ${launchExit.spawnError.message}\n`;
        stdoutParts.push(stdoutCaptured);
        if (stderrCaptured.length > 0) await appendFile(stderrPath, input.secrets.redact(stderrCaptured), "utf8");

        stream = parseAntigravityStream(stdoutCaptured);
        usage.tokensIn += stream.usage.tokensIn;
        usage.tokensOut += stream.usage.tokensOut;
        usage.cacheReadTokens += stream.usage.cacheReadTokens;
        if (!stream.usageComplete) usageComplete = false;
        if (stream.conversationId) conversationId = stream.conversationId;
        printTimedOut = /^\[agy\] print timeout/m.test(stderrCaptured);
        if (launchExit.timedOut) {
          timedOut = true;
          break;
        }
        const attemptContract = stream.finalMessage
          ? parseCompletionFromText(stream.finalMessage).contract !== undefined
          : false;
        const attemptRecovered = antigravityRecoveredFromRetry(
          stderrCaptured,
          stream,
          launchExit.code,
          attemptContract,
        );
        if (!attemptRecovered && antigravityConnectionDrain(stream.error) && conversationId && resumes < MAX_CONNECTION_RESUMES) {
          resumes += 1;
          await appendFile(
            stderrPath,
            `[antigravity] model connection closed; resuming conversation ${conversationId} (${resumes}/${MAX_CONNECTION_RESUMES})\n`,
            "utf8",
          );
          continue;
        }
        break;
      }
    } finally {
      // Re-scrub every attempt once every token version from the run is known.
      await writeFile(transcriptPath, input.secrets.redact(stdoutParts.join("")), "utf8");
      await runHome.cleanup();
    }

    const wallClockSeconds = Number(process.hrtime.bigint() - start) / 1e9;
    // A killed agy writes no SUCCESS result, so the timeout must reach the claim
    // errors for consumers to tell a time-limit run from an infra kill.
    const timeoutError = timedOut
      ? `[antigravity] agent timed out after ${Math.round((input.env.agentTimeoutMs ?? wallClockSeconds * 1000) / 1000)}s`
      : undefined;
    if (timeoutError) await appendFile(stderrPath, `${timeoutError}\n`, "utf8");

    const finalMessage = stream.finalMessage;
    const completionParse = finalMessage
      ? parseCompletionFromText(finalMessage)
      : { errors: ["agent produced no final message"] };
    const recoveredRetry =
      !timedOut &&
      !printTimedOut &&
      antigravityRecoveredFromRetry(stderrCaptured, stream, launchExit.code, completionParse.contract !== undefined);
    if (recoveredRetry) {
      await appendFile(
        stderrPath,
        input.secrets.redact(
          `[antigravity] final agent_response completed with a valid contract; graded as finished despite stale retry error reported at exit: ${stream.recoveredError}\n`,
        ),
        "utf8",
      );
    } else {
      completionParse.errors.unshift(...antigravityRunErrors(stderrCaptured, stream, launchExit.code));
    }
    if (timeoutError) completionParse.errors.unshift(timeoutError);

    const exitReason: ExitReason = (() => {
      // Ran out of clock. Salvage the workspace as agent_error (never an infra
      // fault) so every harness is penalised identically for a timeout.
      if (timedOut) return "agent_error";
      if (printTimedOut) return "agent_error";
      if (stream.isError && !recoveredRetry) return "agent_error";
      if (launchExit.code === null) return "crashed";
      if (launchExit.code !== 0 && !recoveredRetry) return "agent_error";
      return "success";
    })();

    const result: AdapterRunResult = {
      exitReason,
      tokensIn: usage.tokensIn,
      tokensOut: usage.tokensOut,
      cacheReadTokens: usage.cacheReadTokens,
      cacheCreationTokens: 0,
      // agy records no dollar figure (subscription quota); the zero is a
      // placeholder, and comparable cost comes from tokens x the price table.
      costUsd: 0,
      costUsdAvailable: false,
      wallClockSeconds,
      modelId: stream.modelId ?? modelId,
      rawTranscriptPath: transcriptPath,
    };
    // Without a result total the run was cut short: the summed steps omit any
    // model call still in flight, as can a deadline kill or a print timeout.
    if (!usageComplete || timedOut || printTimedOut) result.usageComplete = false;
    if (sessionsPath) result.sessionsPath = sessionsPath;
    if (finalMessage) result.finalMessage = finalMessage;
    if (completionParse.contract) result.completion = completionParse.contract;
    if (completionParse.errors.length > 0) result.completionErrors = completionParse.errors;
    if (containerImage) {
      result.extra = {
        harness_image_ref: containerImage.ref,
        harness_image_id: containerImage.id,
      };
    }
    return input.secrets.redactValue(result);
  }

  async dispose(): Promise<void> {
    await this.homeSeed?.cleanup();
    this.homeSeed = undefined;
    this.setupPromise = undefined;
    this.setupContainerized = undefined;
  }
}
