import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { appendFile, lstat, mkdir, readdir, readFile, rm } from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";
import type { DockerImageIdentity } from "../runner/docker.js";
import type { HarnessExecutionSettings } from "../results/schema.js";
import { parseCompletionFromText } from "./completion.js";
import { readCliOption, requireEffort } from "./effort.js";
import { ensureComposedAgentImage, resolveHarnessCliVersion } from "./harness-images.js";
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
} from "./launch.js";
import type {
  AdapterModelUsage,
  AdapterRunInput,
  AdapterRunResult,
  DescribeContext,
  ExitReason,
  HarnessAdapter,
} from "./types.js";

// Where the host-built Muse home is mounted inside the agent container.
const CONTAINER_MUSECODE_HOME = "/harness-musecode-home";
const DEFAULT_MODEL = "muse-wonder-1.0";
// `muse exec --reasoning-effort` (alias --effort); the Meta provider rejects "none".
const MUSECODE_EFFORT_LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max", "ultra"] as const;
// The run home holds one directory per XDG root, so the CLI writes nothing under
// $HOME and the session logs that carry usage stay inside the per-run clone.
const MUSECODE_XDG_DIRS = {
  XDG_CONFIG_HOME: "config",
  XDG_DATA_HOME: "data",
  XDG_STATE_HOME: "state",
  XDG_CACHE_HOME: "cache",
} as const;

export interface MusecodeAdapterOptions {
  model?: string;
  binPath?: string;
  extraArgs?: string[];
  env?: NodeJS.ProcessEnv;
  // Reusable operator-managed Muse config root (file-backed auth.json only).
  homeDir?: string;
  // Overrides the harness name in results (e.g. a configured variant).
  name?: string;
  // Additional environment variables forwarded without placing their values in argv.
  authEnv?: string[];
}

// Whether a Muse auth.json carries a credential the CLI can use from the file
// itself. A macOS login writes only a Keychain-backed stub (storage "keychain",
// no key or token, schema 2) that a Linux container cannot read.
export function musecodeAuthHasInlineCredential(text: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return false;
  }
  const providers = isRecord(parsed) ? parsed.providers : undefined;
  const meta = isRecord(providers) ? providers.meta : undefined;
  if (!isRecord(meta)) return false;
  const filled = (value: unknown) => typeof value === "string" && value.trim().length > 0;
  return filled(meta.api_key) || filled(meta.access_token);
}

export function hasMusecodeExplicitAuth(env: NodeJS.ProcessEnv): boolean {
  return Boolean(env.META_API_KEY?.trim());
}

// Headless argv. Usage is read back from the session log of this exact session
// id, so the session log must stay enabled (never --no-session-log).
export function musecodeArgs(
  prompt: string,
  model: string,
  sessionId: string,
  extraArgs: readonly string[] = [],
): string[] {
  return [
    "exec",
    "--json",
    // Disables approval and the bubblewrap sandbox, which cannot nest inside
    // the agent container, and trusts the workspace for this run.
    "--yolo",
    "--session-id",
    sessionId,
    "--model",
    model,
    ...extraArgs,
    "--",
    prompt,
  ];
}

export function musecodeRunEnvironment(home?: string): Record<string, string> {
  const env: Record<string, string> = {
    FORCE_COLOR: "0",
    NO_COLOR: "1",
    CI: "1",
  };
  if (home) {
    for (const [name, dir] of Object.entries(MUSECODE_XDG_DIRS)) env[name] = `${home}/${dir}`;
  }
  return env;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isUsageCount(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function optionalUsageCountValid(usage: Record<string, unknown>, key: string): boolean {
  return !Object.prototype.hasOwnProperty.call(usage, key) || isUsageCount(usage[key]);
}

export function parseMusecodeJsonLines(text: string): Record<string, unknown>[] {
  const records: Record<string, unknown>[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const record: unknown = JSON.parse(line);
      if (isRecord(record)) records.push(record);
    } catch {
      // A truncated last line (killed run) must not drop the records before it.
    }
  }
  return records;
}

export interface MusecodeStreamSummary {
  finalMessage?: string;
  modelId?: string;
  // True once any run.terminal.* record arrived; a killed run never writes one.
  terminalSeen: boolean;
  isError: boolean;
  errorMessage?: string;
}

// The --json stdout stream: the final answer, the effective model and how the
// run ended. It carries no token usage (see readMusecodeSessionUsage).
export function parseMusecodeStream(text: string): MusecodeStreamSummary {
  let deltas = "";
  let terminalText: string | undefined;
  let modelId: string | undefined;
  let terminalSeen = false;
  let isError = false;
  let errorMessage: string | undefined;

  for (const record of parseMusecodeJsonLines(text)) {
    const type = record.payload_type;
    const payload = record.payload;
    if (typeof type !== "string" || !isRecord(payload)) continue;
    if (type === "run.model.configured") {
      // stdout flattens the record; the session log nests it under `record`.
      const configured = isRecord(payload.record) ? payload.record.model_id : payload.model_id;
      if (typeof configured === "string" && configured.length > 0) modelId = configured;
    } else if (type === "run.output.delta") {
      if (typeof payload.text === "string") deltas += payload.text;
    } else if (type.startsWith("run.terminal.")) {
      terminalSeen = true;
      const terminal = typeof payload.terminal === "string"
        ? payload.terminal
        : type.slice("run.terminal.".length);
      if (terminal === "completed") {
        isError = false;
        errorMessage = undefined;
        if (typeof payload.text === "string" && payload.text.length > 0) terminalText = payload.text;
      } else {
        isError = true;
        errorMessage = typeof payload.reason === "string" && payload.reason.length > 0
          ? `muse run ${terminal}: ${payload.reason}`
          : `muse run ${terminal}`;
      }
    }
  }

  const finalMessage = terminalText ?? (deltas.length > 0 ? deltas : undefined);
  return {
    ...(finalMessage ? { finalMessage } : {}),
    ...(modelId ? { modelId } : {}),
    terminalSeen,
    isError,
    ...(errorMessage ? { errorMessage } : {}),
  };
}

export interface MusecodeUsageSummary {
  tokensIn: number;
  tokensOut: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  models: AdapterModelUsage[];
  usageComplete: boolean;
  // Linked child sessions whose model calls left no log (see readMusecodeSessionUsage).
  unloggedChildSessions?: number;
}

// Sum every model call recorded in the session logs (main session, reminder
// agents, spawned subagents and workflow children). Only `model_completed`
// events count: the sibling `goal_usage_attribution` event repeats the same
// quantities. Records are deduplicated by id.
//
// input_tokens INCLUDES cached tokens (OpenAI Responses convention; the CLI's
// own counted-once prompt total equals input_tokens) and output_tokens includes
// reasoning_tokens, so Metabench tokens_in is input minus cache reads.
export function aggregateMusecodeSessionUsage(
  records: readonly Record<string, unknown>[],
  fallbackModel = DEFAULT_MODEL,
): MusecodeUsageSummary {
  const seen = new Set<string>();
  const byModel = new Map<string, Omit<AdapterModelUsage, "modelId">>();
  let invalid = false;

  for (const record of records) {
    if (record.payload_type !== "runtime.session" || !isRecord(record.payload)) continue;
    const event = record.payload.event;
    if (!isRecord(event) || event.kind !== "model_completed") continue;
    if (typeof record.id === "string") {
      if (seen.has(record.id)) continue;
      seen.add(record.id);
    }
    const usage = event.usage;
    if (!isRecord(usage) || !isUsageCount(usage.input_tokens) || !isUsageCount(usage.output_tokens)) {
      invalid = true;
      continue;
    }
    if (
      !optionalUsageCountValid(usage, "cache_read_tokens") ||
      !optionalUsageCountValid(usage, "cached_tokens") ||
      !optionalUsageCountValid(usage, "cache_write_tokens")
    ) {
      invalid = true;
    }
    const cacheRead = isUsageCount(usage.cache_read_tokens)
      ? usage.cache_read_tokens
      : isUsageCount(usage.cached_tokens)
        ? usage.cached_tokens
        : 0;
    if (
      cacheRead > usage.input_tokens ||
      (isUsageCount(usage.cached_tokens) && usage.cached_tokens > usage.input_tokens)
    ) {
      invalid = true;
    }
    const model = typeof event.model === "string" && event.model.length > 0 ? event.model : fallbackModel;
    const current = byModel.get(model) ?? {
      tokensIn: 0,
      tokensOut: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
    };
    current.tokensIn += Math.max(0, usage.input_tokens - cacheRead);
    current.tokensOut += usage.output_tokens;
    current.cacheReadTokens += cacheRead;
    current.cacheCreationTokens += isUsageCount(usage.cache_write_tokens) ? usage.cache_write_tokens : 0;
    byModel.set(model, current);
  }

  const models = [...byModel]
    .map(([modelId, usage]) => ({ modelId, ...usage }))
    .sort((a, b) => a.modelId.localeCompare(b.modelId));
  const total = { tokensIn: 0, tokensOut: 0, cacheReadTokens: 0, cacheCreationTokens: 0 };
  for (const usage of models) {
    total.tokensIn += usage.tokensIn;
    total.tokensOut += usage.tokensOut;
    total.cacheReadTokens += usage.cacheReadTokens;
    total.cacheCreationTokens += usage.cacheCreationTokens;
  }
  return { ...total, models, usageComplete: !invalid };
}

// <data home>/muse/sessions/YYYY/MM/DD/<session id>/. Only date-shaped parents
// qualify: sibling index directories (.msp-view-v1/<session id>) are not logs.
// The home is writable from the agent container, so symlinks are never followed.
async function findMusecodeSessionDirs(sessionsRoot: string, sessionId: string): Promise<string[]> {
  const found: string[] = [];
  const subdirs = async (dir: string, pattern: RegExp): Promise<string[]> => {
    try {
      return (await readdir(dir, { withFileTypes: true }))
        .filter((entry) => entry.isDirectory() && pattern.test(entry.name))
        .map((entry) => join(dir, entry.name))
        .sort();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  };
  for (const year of await subdirs(sessionsRoot, /^\d{4}$/)) {
    for (const month of await subdirs(year, /^\d{2}$/)) {
      for (const day of await subdirs(month, /^\d{2}$/)) {
        const candidate = join(day, sessionId);
        try {
          if ((await lstat(candidate)).isDirectory()) found.push(candidate);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
      }
    }
  }
  return found;
}

// Every session.jsonl under the session dir: the main log plus one per
// subagent/<child>/ at any depth (reminders, spawned agents, workflow children).
async function findSessionLogs(dir: string): Promise<string[]> {
  const logs: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) logs.push(...(await findSessionLogs(path)));
    else if (entry.isFile() && entry.name === "session.jsonl") logs.push(path);
  }
  return logs.sort();
}

// Child sessions the logs link to (reminder agents, spawned subagents). Muse
// 1.4.6 runs the skill-reminder as a linked child with no child_session_log_path
// and no log on disk, so its model calls carry no recorded usage.
export function musecodeChildSessionIds(records: readonly Record<string, unknown>[]): Set<string> {
  const ids = new Set<string>();
  for (const record of records) {
    if (!isRecord(record.payload)) continue;
    for (const holder of [record.payload, record.payload.event]) {
      if (isRecord(holder) && typeof holder.child_session_id === "string" && holder.child_session_id) {
        ids.add(holder.child_session_id);
      }
    }
  }
  return ids;
}

// Read after the CLI exits and before the per-run home is removed. A missing
// session dir or main session log, or a linked child session without a log,
// leaves usage incomplete, not zero.
export async function readMusecodeSessionUsage(
  dataHome: string,
  sessionId: string,
  fallbackModel = DEFAULT_MODEL,
): Promise<MusecodeUsageSummary> {
  const records: Record<string, unknown>[] = [];
  const loggedSessions = new Set<string>();
  let mainLogFound = false;
  for (const sessionDir of await findMusecodeSessionDirs(join(dataHome, "muse", "sessions"), sessionId)) {
    for (const path of await findSessionLogs(sessionDir)) {
      if (path === join(sessionDir, "session.jsonl")) mainLogFound = true;
      loggedSessions.add(basename(dirname(path)));
      // Logs carry large request snapshots; parse only usage and child-link lines.
      const lines = (await readFile(path, "utf8"))
        .split(/\r?\n/)
        .filter((line) => line.includes("model_completed") || line.includes("child_session_id"));
      records.push(...parseMusecodeJsonLines(lines.join("\n")));
    }
  }
  const usage = aggregateMusecodeSessionUsage(records, fallbackModel);
  const unloggedChildSessions = [...musecodeChildSessionIds(records)].filter((id) => !loggedSessions.has(id)).length;
  return {
    ...usage,
    unloggedChildSessions,
    usageComplete: usage.usageComplete && mainLogFound && unloggedChildSessions === 0,
  };
}

export class MusecodeAdapter implements HarnessAdapter {
  readonly name: string;
  private version: string | undefined;
  private museHome: string | undefined;
  private homeSeed: HarnessHomeSeed | undefined;
  // True when the isolated config has muse/auth.json (subscription login or a
  // stored API key). When true, META_API_KEY is not forwarded: the CLI lets the
  // environment key win over stored credentials.
  private usingFileAuth = false;
  private setupPromise: Promise<void> | undefined;
  private setupContainerized: boolean | undefined;
  private harnessImage: DockerImageIdentity | undefined;

  constructor(private readonly opts: MusecodeAdapterOptions = {}) {
    this.name = opts.name ?? "musecode";
    if (opts.extraArgs?.some((arg) => /^(?:--no-session-log|--session-id)(?:=|$)/.test(arg))) {
      throw new Error(
        `[${this.name}] extraArgs must not set --no-session-log or --session-id; usage is read from the run's session log`,
      );
    }
    void this.settings;
  }

  get settings(): HarnessExecutionSettings {
    if (this.opts.extraArgs?.some((arg) => /^(?:-c|--config(?:=|$))/.test(arg))) {
      throw new Error(`[${this.name}] effort cannot be resolved with config overrides`);
    }
    const effort = readCliOption(this.opts.extraArgs, "--effort", this.name);
    const reasoningEffort = readCliOption(this.opts.extraArgs, "--reasoning-effort", this.name);
    if (effort !== undefined && reasoningEffort !== undefined && effort !== reasoningEffort) {
      throw new Error(`Missing or invalid effort setting for ${this.name}; check --effort and --reasoning-effort.`);
    }
    return { effort: requireEffort(effort ?? reasoningEffort, MUSECODE_EFFORT_LEVELS, this.name) };
  }

  private sourceEnv(): NodeJS.ProcessEnv {
    return this.opts.env ?? process.env;
  }

  private bin(): string {
    return this.opts.binPath ?? this.sourceEnv().METABENCH_MUSECODE_BIN ?? "muse";
  }

  private configuredModel(): string {
    return this.opts.model ?? this.sourceEnv().METABENCH_MUSECODE_MODEL ?? DEFAULT_MODEL;
  }

  async describe(ctx?: DescribeContext): Promise<{ version: string }> {
    void this.settings;
    const containerize = !!ctx?.network && (ctx.network.mode !== "open" || !!ctx.network.sandbox);
    if (containerize && !this.harnessImage) {
      if (!ctx?.agentImage) {
        throw new Error(
          "[musecode] containerized run requires the benchmark agent-stage image " +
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
      return Promise.reject(new Error("[musecode] setup execution mode changed after initialization"));
    }
    this.setupContainerized = containerize;
    this.setupPromise ??= this.prepareHome(containerize);
    return this.setupPromise;
  }

  private async prepareHome(containerize: boolean): Promise<void> {
    const operatorDir = this.opts.homeDir ?? this.sourceEnv().METABENCH_MUSECODE_HOME;
    // Prefer a file-backed Muse auth.json (subscription login or stored key).
    // META_API_KEY is only a fallback when none is available — otherwise a
    // shell-exported key would silently override the subscription login.
    const seed = await createHarnessHomeSeed("musecode", {
      ...(operatorDir ? { sourceHome: operatorDir } : {}),
      env: this.sourceEnv(),
      copyAuth: true,
    });
    try {
      for (const dir of Object.values(MUSECODE_XDG_DIRS)) {
        await mkdir(join(seed.path, dir), { recursive: true, mode: 0o700 });
      }
      let hasConfigAuth = seed.copiedAuth;
      if (hasConfigAuth) {
        const authPath = credentialFilePath("musecode", seed.path);
        if (!musecodeAuthHasInlineCredential(await readFile(authPath, "utf8"))) {
          await rm(authPath, { force: true });
          hasConfigAuth = false;
          process.stderr.write(
            "[musecode] setup: ignoring auth.json without an inline credential (e.g. a macOS Keychain login)\n",
          );
        }
      }
      const explicitAuth = hasMusecodeExplicitAuth(this.sourceEnv());
      this.usingFileAuth = hasConfigAuth;
      if (hasConfigAuth) {
        process.stderr.write("[musecode] setup: credentials from file-backed auth.json\n");
      } else if (explicitAuth) {
        process.stderr.write(
          "[musecode] setup: credentials from META_API_KEY (no file-backed auth.json found)\n",
        );
      }
      if (containerize && !hasConfigAuth && !explicitAuth) {
        throw new Error(
          "[musecode] no Muse Code auth found. Provide a file-backed Muse auth.json via " +
            "METABENCH_MUSECODE_HOME, $XDG_CONFIG_HOME/muse or ~/.config/muse (a macOS Keychain login " +
            "cannot be copied; supply a Linux-style auth.json), or set META_API_KEY as a fallback.",
        );
      }
      this.homeSeed = seed;
      this.museHome = seed.path;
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
    const sessionId = randomUUID();
    const args = musecodeArgs(input.prompt, modelId, sessionId, this.opts.extraArgs);
    const transcriptPath = join(input.env.logDir, "transcript.ndjson");
    const stderrPath = join(input.env.logDir, "musecode.stderr.log");
    await mkdir(dirname(transcriptPath), { recursive: true });

    // Only forward META_API_KEY when file-backed auth is absent: the CLI lets
    // the env key win over stored credentials. Open (non-docker) launches merge
    // process.env, so blank it there; container launches only receive secrets
    // via secretEnv / --env-file, so omitting it is enough.
    const secretEnv = this.usingFileAuth
      ? {}
      : collectAuthEnv(this.name, this.sourceEnv(), this.opts.authEnv);
    if (!this.usingFileAuth) {
      input.secrets.addMany(collectSecretValues(this.name, this.sourceEnv(), this.opts.authEnv));
    }
    const configMounts: ConfigMount[] = [];
    const runHome = this.museHome
      ? await cloneCredentialHome(this.museHome, "musecode", "musecode", input.secrets)
      : undefined;

    let env: Record<string, string>;
    if (containerize && runHome) {
      configMounts.push({ hostDir: runHome.path, containerDir: CONTAINER_MUSECODE_HOME });
      env = musecodeRunEnvironment(CONTAINER_MUSECODE_HOME);
    } else {
      env = musecodeRunEnvironment(runHome?.path);
    }
    if (this.usingFileAuth && !containerize) env.META_API_KEY = "";

    let sessionUsage: MusecodeUsageSummary | undefined;
    let sessionUsageError: string | undefined;
    let sessionsPath: string | undefined;
    const start = process.hrtime.bigint();
    const handle = await launchHarness({
      bin: containerize ? "muse" : this.bin(),
      args,
      env,
      ...(Object.keys(secretEnv).length ? { secretEnv } : {}),
      workspaceDir: input.workspaceDir,
      network: toLaunchNetwork(input.network),
      ...(this.harnessImage ? { image: this.harnessImage } : {}),
      ...(configMounts.length ? { configMounts } : {}),
      ...(runHome
        ? {
            // Launch cleanup removes the run home, so read the session logs
            // (the only usage source) and archive redacted journals first.
            cleanup: async () => {
              try {
                try {
                  sessionUsage = await readMusecodeSessionUsage(
                    join(runHome.path, MUSECODE_XDG_DIRS.XDG_DATA_HOME),
                    sessionId,
                    modelId,
                  );
                } catch (error) {
                  sessionUsageError = error instanceof Error ? error.message : String(error);
                }
                const sessionsRoot = join(runHome.path, MUSECODE_XDG_DIRS.XDG_DATA_HOME, "muse", "sessions");
                const sessionDirs = await findMusecodeSessionDirs(sessionsRoot, sessionId).catch(() => []);
                if (sessionDirs.length > 0) {
                  sessionsPath = await archiveHarnessSessions({
                    sources: sessionDirs.map((dir) => ({
                      srcDir: dir,
                      boundRoot: runHome.path,
                      destSubdir: relative(sessionsRoot, dir),
                    })),
                    destRoot: join(input.env.logDir, "sessions"),
                    secrets: input.secrets,
                    credentialFile: credentialFilePath("musecode", runHome.path),
                  });
                }
              } finally {
                await runHome.cleanup();
              }
            },
          }
        : {}),
    });
    handle.stdin.end();

    const transcript = createWriteStream(transcriptPath, { flags: "a" });
    let stdoutCaptured = "";
    handle.stdout.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      stdoutCaptured += text;
      transcript.write(input.secrets.redact(text));
    });
    let stderrCaptured = "";
    handle.stderr.on("data", (chunk: Buffer) => {
      stderrCaptured += chunk.toString("utf8");
    });

    const launchExit = await waitForLaunchExit(handle, input.env.agentTimeoutMs);
    if (launchExit.spawnError) {
      stderrCaptured += `\nspawn error: ${launchExit.spawnError.message}\n`;
    }
    if (sessionUsageError) {
      stderrCaptured += `\n[musecode] session usage could not be read: ${sessionUsageError}\n`;
    }
    if (sessionUsage?.unloggedChildSessions) {
      stderrCaptured +=
        `\n[musecode] usage incomplete: ${sessionUsage.unloggedChildSessions} linked child session(s) ` +
        "(e.g. the skill-reminder) left no session log, so their model calls are not counted\n";
    }
    const wallClockSeconds = Number(process.hrtime.bigint() - start) / 1e9;
    await new Promise<void>((res) => transcript.end(res));

    if (stderrCaptured.length > 0) {
      await appendFile(stderrPath, input.secrets.redact(stderrCaptured), "utf8");
    }
    // Muse writes no terminal record when killed, so the timeout must reach the
    // claim errors for consumers to tell a time-limit run from an infra kill.
    const timeoutError = launchExit.timedOut
      ? `[musecode] agent timed out after ${Math.round((input.env.agentTimeoutMs ?? 0) / 1000)}s`
      : undefined;
    if (timeoutError) {
      await appendFile(stderrPath, `${timeoutError}\n`, "utf8");
    }

    const stream = parseMusecodeStream(stdoutCaptured);
    const usage: MusecodeUsageSummary = sessionUsage ?? {
      tokensIn: 0,
      tokensOut: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      models: [],
      usageComplete: false,
    };
    const finalMessage = stream.finalMessage;
    const completionParse = finalMessage
      ? parseCompletionFromText(finalMessage)
      : { errors: ["agent produced no final message"] };
    if (stream.errorMessage) {
      completionParse.errors.unshift(stream.errorMessage);
    }
    if (timeoutError) completionParse.errors.unshift(timeoutError);

    const exitReason: ExitReason = (() => {
      // Ran out of clock. Salvage the workspace as agent_error (never an infra
      // fault) so every harness is penalised identically for a timeout.
      if (launchExit.timedOut) return "agent_error";
      if (stream.isError) return "agent_error";
      if (launchExit.code === null) return "crashed";
      if (launchExit.code !== 0) return "agent_error";
      return "success";
    })();

    const result: AdapterRunResult = {
      exitReason,
      tokensIn: usage.tokensIn,
      tokensOut: usage.tokensOut,
      cacheReadTokens: usage.cacheReadTokens,
      cacheCreationTokens: usage.cacheCreationTokens,
      // Muse Code records no dollar figure; the zero is a placeholder, and
      // comparable cost comes from tokens x the price table.
      costUsd: 0,
      costUsdAvailable: false,
      wallClockSeconds,
      modelId: stream.modelId ?? modelId,
      rawTranscriptPath: transcriptPath,
    };
    // Without a terminal record the run was cut short and the logs may lag.
    if (!usage.usageComplete || !stream.terminalSeen) result.usageComplete = false;
    if (sessionsPath) result.sessionsPath = sessionsPath;
    if (usage.models.length > 0) result.models = usage.models;
    if (finalMessage) result.finalMessage = finalMessage;
    if (completionParse.contract) result.completion = completionParse.contract;
    if (completionParse.errors.length > 0) result.completionErrors = completionParse.errors;
    if (handle.containerImage) {
      result.extra = {
        harness_image_ref: handle.containerImage.ref,
        harness_image_id: handle.containerImage.id,
      };
    }
    return input.secrets.redactValue(result);
  }

  async dispose(): Promise<void> {
    await this.homeSeed?.cleanup();
    this.homeSeed = undefined;
    this.museHome = undefined;
    this.setupPromise = undefined;
    this.setupContainerized = undefined;
  }
}
