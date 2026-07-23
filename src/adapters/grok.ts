import { createWriteStream } from "node:fs";
import { appendFile, mkdir, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { DockerImageIdentity } from "../runner/docker.js";
import { parseCompletionFromText } from "./completion.js";
import { ensureComposedAgentImage, resolveHarnessCliVersion } from "./harness-images.js";
import {
  cloneCredentialHome,
  createHarnessHomeSeed,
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

// Where the host-built GROK_HOME is mounted inside the agent container.
const CONTAINER_GROK_HOME = "/harness-grok-home";
const DEFAULT_MODEL = "grok-4.5";

export interface GrokAdapterOptions {
  model?: string;
  binPath?: string;
  extraArgs?: string[];
  // Reusable operator-managed GROK_HOME (file-backed auth.json only).
  homeDir?: string;
  // Overrides the harness name in results (e.g. a configured variant).
  name?: string;
  // Additional environment variables forwarded without placing their values in argv.
  authEnv?: string[];
}

export function hasGrokExplicitAuth(env: NodeJS.ProcessEnv): boolean {
  return Boolean(env.XAI_API_KEY?.trim() || env.GROK_CODE_XAI_API_KEY?.trim());
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

// Parse the headless result/end event's per-model map into the adapter breakdown.
// Tolerates camelCase (CLI docs) and snake_case; skips non-record entries.
export function parseGrokModelUsage(v: unknown): AdapterModelUsage[] {
  if (!isRecord(v)) return [];
  const out: AdapterModelUsage[] = [];
  for (const [modelId, entry] of Object.entries(v)) {
    if (!isRecord(entry) || !modelId) continue;
    const num = (...keys: string[]): number => {
      for (const k of keys) {
        const n = entry[k];
        if (typeof n === "number" && Number.isFinite(n)) return n;
      }
      return 0;
    };
    const usage: AdapterModelUsage = {
      modelId,
      tokensIn: num("inputTokens", "input_tokens"),
      tokensOut: num("outputTokens", "output_tokens"),
      cacheReadTokens: num("cacheReadInputTokens", "cache_read_input_tokens"),
      // Grok headless projector does not currently expose cache-creation tokens.
      cacheCreationTokens: num("cacheCreationInputTokens", "cache_creation_input_tokens"),
    };
    const cost = entry.costUSD ?? entry.cost_usd;
    if (typeof cost === "number" && Number.isFinite(cost)) usage.costUsd = cost;
    out.push(usage);
  }
  return out.sort((a, b) => a.modelId.localeCompare(b.modelId));
}

export function extractGrokStreamText(events: readonly Record<string, unknown>[]): string {
  let text = "";
  for (const event of events) {
    if (event.type === "text" && typeof event.data === "string") text += event.data;
  }
  return text;
}

export function parseGrokJsonLines(text: string): Record<string, unknown>[] {
  const events: Record<string, unknown>[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const event: unknown = JSON.parse(line);
      if (isRecord(event)) events.push(event);
    } catch {
      // Grok may mix non-JSON diagnostics into a failed stream; keep parsing.
    }
  }
  return events;
}

export interface GrokUsageSummary {
  tokensIn: number;
  tokensOut: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  costUsd: number;
  costUsdAvailable: boolean;
  models: AdapterModelUsage[];
  finalMessage?: string;
  modelId?: string;
  isError: boolean;
  errorMessage?: string;
}

export function aggregateGrokStream(text: string, fallbackModel?: string): GrokUsageSummary {
  const events = parseGrokJsonLines(text);
  let tokensIn = 0;
  let tokensOut = 0;
  let cacheReadTokens = 0;
  let cacheCreationTokens = 0;
  let costUsd = 0;
  let costUsdAvailable = false;
  let models: AdapterModelUsage[] = [];
  let isError = false;
  let errorMessage: string | undefined;
  let modelId = fallbackModel;
  let finalMessage = extractGrokStreamText(events);

  for (const event of events) {
    if (event.type === "error") {
      isError = true;
      if (typeof event.message === "string") errorMessage = event.message;
    }
    // Spend fields live on `end` (streaming-json) or a terminal object without type
    // when callers use --output-format json (single object, not NDJSON).
    const isEnd = event.type === "end" || (event.type === undefined && typeof event.text === "string");
    if (!isEnd && event.type !== "error") continue;

    if (typeof event.text === "string" && event.text.length > 0) finalMessage = event.text;
    if (isRecord(event.usage)) {
      const u = event.usage;
      if (typeof u.input_tokens === "number") tokensIn = u.input_tokens;
      if (typeof u.output_tokens === "number") tokensOut = u.output_tokens;
      if (typeof u.cache_read_input_tokens === "number") cacheReadTokens = u.cache_read_input_tokens;
      if (typeof u.cache_creation_input_tokens === "number") {
        cacheCreationTokens = u.cache_creation_input_tokens;
      }
    }
    const mu = parseGrokModelUsage(event.modelUsage);
    if (mu.length > 0) {
      models = mu;
      if (!modelId) modelId = mu[0]!.modelId;
    }
    // Complete cost only — partial/incomplete omits floats so we never record a
    // fake total (see Grok headless docs: cost_is_partial / usage_is_incomplete).
    if (event.cost_is_partial === true || event.usage_is_incomplete === true) {
      costUsdAvailable = false;
      costUsd = 0;
    } else if (typeof event.total_cost_usd === "number" && Number.isFinite(event.total_cost_usd)) {
      costUsd = event.total_cost_usd;
      costUsdAvailable = true;
    }
  }

  // Single-object --output-format json (not NDJSON) still yields one parseable line.
  if (events.length === 1 && events[0] && events[0].type === undefined && typeof events[0].text === "string") {
    finalMessage = events[0].text;
  }

  return {
    tokensIn,
    tokensOut,
    cacheReadTokens,
    cacheCreationTokens,
    costUsd,
    costUsdAvailable,
    models,
    ...(finalMessage ? { finalMessage } : {}),
    ...(modelId ? { modelId } : {}),
    isError,
    ...(errorMessage ? { errorMessage } : {}),
  };
}

export function grokRunEnvironment(): Record<string, string> {
  return {
    FORCE_COLOR: "0",
    NO_COLOR: "1",
    CI: "1",
    // Keep stdout clean for JSON and skip update checks inside containers.
    GROK_DISABLE_AUTOUPDATER: "1",
  };
}

export class GrokAdapter implements HarnessAdapter {
  readonly name: string;
  private version: string | undefined;
  private grokHome: string | undefined;
  private homeSeed: HarnessHomeSeed | undefined;
  // True when isolated GROK_HOME has auth.json (subscription/OIDC login).
  // When true, XAI_API_KEY is not forwarded so the CLI cannot prefer API billing.
  private usingFileAuth = false;
  private setupPromise: Promise<void> | undefined;
  private setupContainerized: boolean | undefined;
  private harnessImage: DockerImageIdentity | undefined;

  constructor(private readonly opts: GrokAdapterOptions = {}) {
    this.name = opts.name ?? "grok";
  }

  private bin(): string {
    return this.opts.binPath ?? process.env.METABENCH_GROK_BIN ?? "grok";
  }

  private configuredModel(): string {
    return this.opts.model ?? process.env.METABENCH_GROK_MODEL ?? DEFAULT_MODEL;
  }

  async describe(ctx?: DescribeContext): Promise<{ version: string }> {
    const containerize = !!ctx?.network && (ctx.network.mode !== "open" || !!ctx.network.sandbox);
    if (containerize && !this.harnessImage) {
      if (!ctx?.agentImage) {
        throw new Error(
          "[grok] containerized run requires the benchmark agent-stage image " +
            "(DescribeContext.agentImage) to compose the agent image",
        );
      }
      this.harnessImage = await ensureComposedAgentImage(
        this.name,
        ctx.agentImage,
        process.env,
        ctx.benchmarkSlug ?? "",
      );
    }
    this.version ??= resolveHarnessCliVersion(this.name, process.env);
    await this.ensureSetup(containerize);
    return { version: this.version };
  }

  private ensureSetup(containerize: boolean): Promise<void> {
    if (this.setupPromise && this.setupContainerized !== containerize) {
      return Promise.reject(new Error("[grok] setup execution mode changed after initialization"));
    }
    this.setupContainerized = containerize;
    this.setupPromise ??= this.prepareHome(containerize);
    return this.setupPromise;
  }

  private async prepareHome(containerize: boolean): Promise<void> {
    const operatorDir = this.opts.homeDir ?? process.env.METABENCH_GROK_HOME;
    // Prefer file-backed login (subscription/OIDC ~/.grok/auth.json). Explicit
    // API keys are only a fallback when no auth.json is available — otherwise a
    // shell-exported XAI_API_KEY would silently override SuperGrok credentials.
    const seed = await createHarnessHomeSeed("grok", {
      ...(operatorDir ? { sourceHome: operatorDir } : {}),
      copyAuth: true,
    });
    try {
      const hasConfigAuth = await hasGrokHomeAuth(seed.path);
      const explicitAuth = hasGrokExplicitAuth(process.env);
      this.usingFileAuth = hasConfigAuth;
      if (hasConfigAuth) {
        process.stderr.write("[grok] setup: credentials from file-backed login\n");
      } else if (explicitAuth) {
        process.stderr.write(
          "[grok] setup: credentials from XAI_API_KEY (no file-backed login found)\n",
        );
      }
      if (containerize && !hasConfigAuth && !explicitAuth) {
        throw new Error(
          "[grok] no Grok auth found. Provide a file-backed ~/.grok/auth.json / METABENCH_GROK_HOME " +
            "containing auth.json, or set XAI_API_KEY (from console.x.ai) as a fallback.",
        );
      }
      this.homeSeed = seed;
      this.grokHome = seed.path;
    } catch (error) {
      await seed.cleanup();
      throw error;
    }
  }

  async run(input: AdapterRunInput): Promise<AdapterRunResult> {
    const containerize = !!input.network?.containerize;
    await this.ensureSetup(containerize);

    const modelId = this.configuredModel().trim();
    const args = [
      "-p",
      input.prompt,
      "--output-format",
      "streaming-json",
      "--always-approve",
      "--no-auto-update",
      "--no-memory",
      "-m",
      modelId,
      ...(this.opts.extraArgs ?? []),
    ];
    const transcriptPath = join(input.env.logDir, "transcript.ndjson");
    const stderrPath = join(input.env.logDir, "grok.stderr.log");
    await mkdir(dirname(transcriptPath), { recursive: true });

    const env = grokRunEnvironment();
    // Only forward API-key env when file-backed auth is absent. If both are
    // present, subscription/OIDC auth.json must win over shell XAI_API_KEY.
    // Open (non-docker) launches merge process.env; blank these so a host
    // XAI_API_KEY cannot override auth.json. Container launches only receive
    // secrets via secretEnv / --env-file, so omitting them is enough there.
    const secretEnv = this.usingFileAuth
      ? {}
      : collectAuthEnv(this.name, process.env, this.opts.authEnv);
    if (this.usingFileAuth) {
      env.XAI_API_KEY = "";
      env.GROK_CODE_XAI_API_KEY = "";
    } else {
      input.secrets.addMany(collectSecretValues(this.name, process.env, this.opts.authEnv));
    }
    const configMounts: ConfigMount[] = [];
    const runHome = this.grokHome
      ? await cloneCredentialHome(this.grokHome, "grok", "grok", input.secrets)
      : undefined;

    if (containerize && runHome) {
      configMounts.push({ hostDir: runHome.path, containerDir: CONTAINER_GROK_HOME });
      env.GROK_HOME = CONTAINER_GROK_HOME;
    } else if (runHome) {
      env.GROK_HOME = runHome.path;
    }

    const start = process.hrtime.bigint();
    const handle = await launchHarness({
      bin: containerize ? "grok" : this.bin(),
      args,
      env,
      ...(Object.keys(secretEnv).length ? { secretEnv } : {}),
      workspaceDir: input.workspaceDir,
      network: toLaunchNetwork(input.network),
      ...(this.harnessImage ? { image: this.harnessImage } : {}),
      ...(configMounts.length ? { configMounts } : {}),
      ...(runHome ? { cleanup: runHome.cleanup } : {}),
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

    const launchExit = await waitForLaunchExit(handle);
    if (launchExit.spawnError) {
      stderrCaptured += `\nspawn error: ${launchExit.spawnError.message}\n`;
    }
    const wallClockSeconds = Number(process.hrtime.bigint() - start) / 1e9;
    await new Promise<void>((res) => transcript.end(res));

    if (stderrCaptured.length > 0) {
      await appendFile(stderrPath, input.secrets.redact(stderrCaptured), "utf8");
    }

    const usage = aggregateGrokStream(stdoutCaptured, modelId);
    const finalMessage = usage.finalMessage;
    const completionParse = finalMessage
      ? parseCompletionFromText(finalMessage)
      : { errors: ["agent produced no final message"] };
    if (usage.errorMessage) {
      completionParse.errors.unshift(usage.errorMessage);
    }

    const exitReason: ExitReason = (() => {
      if (usage.isError) return "agent_error";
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
      costUsd: usage.costUsd,
      costUsdAvailable: usage.costUsdAvailable,
      wallClockSeconds,
      modelId: usage.modelId ?? modelId,
      rawTranscriptPath: transcriptPath,
    };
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
    this.grokHome = undefined;
    this.setupPromise = undefined;
    this.setupContainerized = undefined;
  }
}

async function hasGrokHomeAuth(home: string): Promise<boolean> {
  try {
    return (await stat(join(home, "auth.json"))).isFile();
  } catch {
    return false;
  }
}
