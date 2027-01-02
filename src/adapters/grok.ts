import { createWriteStream } from "node:fs";
import { appendFile, mkdir, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { StringDecoder } from "node:string_decoder";
import type { DockerImageIdentity } from "../runner/docker.js";
import type { HarnessExecutionSettings } from "../results/schema.js";
import { parseCompletionFromText } from "./completion.js";
import { readCliOption, requireEffort } from "./effort.js";
import { ensureComposedAgentImage, resolveHarnessCliVersion } from "./harness-images.js";
import {
  cloneCredentialHome,
  createHarnessHomeSeed,
  credentialFilePath,
  type HarnessHomeSeed,
} from "./harness-home.js";
import { archiveHarnessSessions } from "./session-archive.js";
import { createSecretRedactingTransform } from "./secrets.js";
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
const DEFAULT_MODEL = "grok-4.6";
// Headless Grok CLI defaults to 512 turns and stops early with max_turns_reached
// even when agent.timeout still has budget. Both 1.0.46 and 2.0.31 require a
// positive u32 (1..=4294967295; 0 is rejected), so pass a high safe cap unless
// extraArgs already sets --max-turns.
export const DEFAULT_GROK_MAX_TURNS = 10_000;
// Cap any single buffered NDJSON line well below V8's string limit so a
// pathologically huge single event line is skipped rather than crashing the run.
const DEFAULT_MAX_LINE_CHARS = 32 * 1024 * 1024;
// https://docs.x.ai/developers/model-capabilities/text/reasoning
const GROK_EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;

export interface GrokAdapterOptions {
  model?: string;
  binPath?: string;
  extraArgs?: string[];
  env?: NodeJS.ProcessEnv;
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

function usageValue(record: Record<string, unknown>, ...keys: string[]): number | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
  }
  return undefined;
}

function optionalUsageValuesValid(record: Record<string, unknown>, ...keys: string[]): boolean {
  for (const key of keys) {
    if (
      Object.prototype.hasOwnProperty.call(record, key) &&
      usageValue(record, key) === undefined
    ) {
      return false;
    }
  }
  return true;
}

// Parse the headless result/end event's per-model map into the adapter breakdown.
// Tolerates camelCase (CLI docs) and snake_case; skips non-record entries.
export function parseGrokModelUsage(v: unknown): AdapterModelUsage[] {
  if (!isRecord(v)) return [];
  const out: AdapterModelUsage[] = [];
  for (const [modelId, entry] of Object.entries(v)) {
    if (!isRecord(entry) || !modelId) continue;
    const num = (...keys: string[]): number => {
      return usageValue(entry, ...keys) ?? 0;
    };
    const usage: AdapterModelUsage = {
      modelId,
      // Same disjoint-bucket semantics as the flat usage block (see
      // aggregateGrokStream): inputTokens already excludes cacheReadInputTokens.
      tokensIn: num("inputTokens", "input_tokens"),
      tokensOut: num("outputTokens", "output_tokens"),
      cacheReadTokens: num("cacheReadInputTokens", "cache_read_input_tokens"),
      // Grok headless projector does not currently expose cache-creation tokens.
      cacheCreationTokens: num("cacheCreationInputTokens", "cache_creation_input_tokens"),
    };
    const cost = entry.costUSD ?? entry.cost_usd;
    if (typeof cost === "number" && Number.isFinite(cost) && cost >= 0) usage.costUsd = cost;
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
  reasoningTokens?: number;
  costUsd: number;
  costUsdAvailable: boolean;
  usageComplete: boolean;
  models: AdapterModelUsage[];
  finalMessage?: string;
  modelId?: string;
  stopReason?: string;
  numTurns?: number;
  maxTurnsReached: boolean;
  isError: boolean;
  errorMessage?: string;
}

// Incremental line-by-line parser for Grok headless NDJSON stdout. Retains only
// compact summary state so multi-hundred-MB streams (e.g. base64 image tool
// updates) never concatenate the full stdout into a single JS string.
export class GrokStreamAggregator {
  private readonly decoder = new StringDecoder("utf8");
  private readonly lineParts: string[] = [];
  private lineLength = 0;
  private discardingOversizedLine = false;
  private eventCount = 0;
  private singleObjectText: string | undefined;
  private streamedText = "";
  private endText: string | undefined;
  private tokensIn = 0;
  private tokensOut = 0;
  private cacheReadTokens = 0;
  private cacheCreationTokens = 0;
  private reasoningTokens: number | undefined;
  private costUsd = 0;
  private costUsdAvailable = false;
  private usageComplete = false;
  private models: AdapterModelUsage[] = [];
  private modelId: string | undefined;
  private stopReason: string | undefined;
  private numTurns: number | undefined;
  private maxTurnsReached = false;
  private isError = false;
  private errorMessage: string | undefined;

  constructor(
    fallbackModel?: string,
    private readonly maxLineChars = DEFAULT_MAX_LINE_CHARS,
  ) {
    this.modelId = fallbackModel;
  }

  push(chunk: Buffer | string): void {
    const text = typeof chunk === "string"
      ? this.decoder.end() + chunk
      : this.decoder.write(chunk);
    if (text.length > 0) this.pushText(text);
  }

  finish(): GrokUsageSummary {
    const trailing = this.decoder.end();
    if (trailing.length > 0) this.pushText(trailing);
    if (!this.discardingOversizedLine && this.lineParts.length > 0) {
      const line = this.lineParts.join("");
      this.lineParts.length = 0;
      this.lineLength = 0;
      this.processLine(line);
    } else {
      this.lineParts.length = 0;
      this.lineLength = 0;
      this.discardingOversizedLine = false;
    }

    const finalMessage =
      this.eventCount === 1 && this.singleObjectText !== undefined
        ? this.singleObjectText
        : (this.endText ?? this.streamedText);

    return {
      tokensIn: this.tokensIn,
      tokensOut: this.tokensOut,
      cacheReadTokens: this.cacheReadTokens,
      cacheCreationTokens: this.cacheCreationTokens,
      ...(this.reasoningTokens !== undefined ? { reasoningTokens: this.reasoningTokens } : {}),
      costUsd: this.costUsd,
      costUsdAvailable: this.costUsdAvailable,
      usageComplete: this.usageComplete,
      models: this.models,
      ...(finalMessage ? { finalMessage } : {}),
      ...(this.modelId ? { modelId: this.modelId } : {}),
      ...(this.stopReason ? { stopReason: this.stopReason } : {}),
      ...(this.numTurns !== undefined ? { numTurns: this.numTurns } : {}),
      maxTurnsReached: this.maxTurnsReached,
      isError: this.isError,
      ...(this.errorMessage ? { errorMessage: this.errorMessage } : {}),
    };
  }

  private pushText(text: string): void {
    let start = 0;
    let nl = text.indexOf("\n", start);
    while (nl >= 0) {
      if (this.discardingOversizedLine) {
        this.discardingOversizedLine = false;
      } else {
        const segmentLen = nl - start;
        if (this.lineLength + segmentLen > this.maxLineChars) {
          this.lineParts.length = 0;
          this.lineLength = 0;
        } else {
          let line: string;
          if (this.lineParts.length === 0) {
            line = text.slice(start, nl);
          } else {
            if (segmentLen > 0) this.lineParts.push(text.slice(start, nl));
            line = this.lineParts.join("");
            this.lineParts.length = 0;
            this.lineLength = 0;
          }
          this.processLine(line);
        }
      }
      start = nl + 1;
      nl = text.indexOf("\n", start);
    }
    if (start < text.length && !this.discardingOversizedLine) {
      const tail = start === 0 ? text : text.slice(start);
      if (this.lineLength + tail.length > this.maxLineChars) {
        this.lineParts.length = 0;
        this.lineLength = 0;
        this.discardingOversizedLine = true;
      } else {
        this.lineParts.push(tail);
        this.lineLength += tail.length;
      }
    }
  }

  private processLine(line: string): void {
    if (!line || !line.trim()) return;
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      // Grok may mix non-JSON diagnostics into a failed stream; keep parsing.
      return;
    }
    if (!isRecord(event)) return;
    this.processEvent(event);
  }

  private processEvent(event: Record<string, unknown>): void {
    this.eventCount += 1;

    if (event.type === "text" && typeof event.data === "string") {
      this.streamedText += event.data;
      return;
    }
    if (event.type === "max_turns_reached") {
      this.maxTurnsReached = true;
      return;
    }
    if (event.type === "error") {
      this.isError = true;
      if (typeof event.message === "string") this.errorMessage = event.message;
    }
    // Spend fields live on `end` (streaming-json) or a terminal object without type
    // when callers use --output-format json (single object, not NDJSON).
    const isEnd = event.type === "end" || (event.type === undefined && typeof event.text === "string");
    if (!isEnd && event.type !== "error") return;

    if (isEnd) {
      if (this.eventCount === 1 && event.type === undefined && typeof event.text === "string") {
        this.singleObjectText = event.text;
      }
      if (typeof event.stopReason === "string" && event.stopReason.length > 0) {
        this.stopReason = event.stopReason;
        if (event.stopReason === "max_turn_requests") this.maxTurnsReached = true;
      }
      const turns = usageValue(event, "num_turns", "numTurns");
      if (turns !== undefined) this.numTurns = turns;
      if (typeof event.error === "string" && event.error.length > 0 && !this.errorMessage) {
        this.errorMessage = event.error;
      }
    }

    if (typeof event.text === "string" && event.text.length > 0) this.endText = event.text;
    if (isRecord(event.usage)) {
      const u = event.usage;
      const input = usageValue(u, "input_tokens", "inputTokens");
      const output = usageValue(u, "output_tokens", "outputTokens");
      const cacheRead = usageValue(u, "cache_read_input_tokens", "cacheReadInputTokens");
      const cacheCreation = usageValue(u, "cache_creation_input_tokens", "cacheCreationInputTokens");
      const reasoning = usageValue(u, "reasoning_tokens", "reasoningTokens");
      if (isEnd) {
        this.usageComplete =
          input !== undefined &&
          output !== undefined &&
          optionalUsageValuesValid(u, "cache_read_input_tokens", "cacheReadInputTokens") &&
          optionalUsageValuesValid(u, "cache_creation_input_tokens", "cacheCreationInputTokens") &&
          event.usage_is_incomplete !== true;
      }
      // The CLI's projected usage buckets are DISJOINT: input_tokens already
      // excludes cache_read_input_tokens — recorded streams show total_tokens =
      // input + cache_read + output exactly, and the CLI's own total_cost_usd
      // prices input/cache/output as separate buckets ($2/$0.30/$6 per 1M on
      // grok-4.5). The raw xAI API is the opposite (its input_tokens INCLUDES
      // cached tokens: docs.x.ai/developers/advanced-api-usage/prompt-caching/
      // usage-and-pricing), but the CLI re-buckets, so — unlike codex — do NOT
      // subtract cache_read here; Metabench tokens_in is already non-cached.
      if (input !== undefined) this.tokensIn = input;
      if (output !== undefined) this.tokensOut = output;
      if (cacheRead !== undefined) this.cacheReadTokens = cacheRead;
      if (cacheCreation !== undefined) this.cacheCreationTokens = cacheCreation;
      if (reasoning !== undefined) this.reasoningTokens = reasoning;
    } else if (isEnd) {
      this.usageComplete = false;
    }
    const mu = parseGrokModelUsage(event.modelUsage);
    if (mu.length > 0) {
      this.models = mu;
      if (!this.modelId) this.modelId = mu[0]!.modelId;
    }
    // Raw-dollar completeness is independent of token completeness: only the
    // dedicated cost flag can invalidate an otherwise finite terminal total.
    if (event.cost_is_partial === true) {
      this.costUsdAvailable = false;
      this.costUsd = 0;
    } else if (
      typeof event.total_cost_usd === "number" &&
      Number.isFinite(event.total_cost_usd) &&
      event.total_cost_usd >= 0
    ) {
      this.costUsd = event.total_cost_usd;
      this.costUsdAvailable = true;
    }
  }
}

export function aggregateGrokStream(text: string, fallbackModel?: string): GrokUsageSummary {
  const aggregator = new GrokStreamAggregator(fallbackModel);
  aggregator.push(text);
  return aggregator.finish();
}

function hasCliOption(args: readonly string[] | undefined, flag: string): boolean {
  for (const arg of args ?? []) {
    if (arg === "--") break;
    if (arg === flag || arg.startsWith(`${flag}=`)) return true;
  }
  return false;
}

export function buildGrokArgs(prompt: string, modelId: string, extraArgs: readonly string[] = []): string[] {
  return [
    "-p",
    prompt,
    "--output-format",
    "streaming-json",
    "--always-approve",
    "--no-auto-update",
    "--no-memory",
    "-m",
    modelId,
    ...(hasCliOption(extraArgs, "--max-turns") ? [] : ["--max-turns", String(DEFAULT_GROK_MAX_TURNS)]),
    ...extraArgs,
  ];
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
    void this.settings;
  }

  get settings(): HarnessExecutionSettings {
    if (this.opts.extraArgs?.some((arg) => /^(?:--config|--settings)(?:=|$)/.test(arg))) {
      throw new Error(`[${this.name}] effort cannot be resolved with config overrides`);
    }
    return {
      effort: requireEffort(readCliOption(this.opts.extraArgs, "--effort", this.name), GROK_EFFORT_LEVELS, this.name),
    };
  }

  private sourceEnv(): NodeJS.ProcessEnv {
    return this.opts.env ?? process.env;
  }

  private bin(): string {
    return this.opts.binPath ?? this.sourceEnv().METABENCH_GROK_BIN ?? "grok";
  }

  private configuredModel(): string {
    return this.opts.model ?? this.sourceEnv().METABENCH_GROK_MODEL ?? DEFAULT_MODEL;
  }

  async describe(ctx?: DescribeContext): Promise<{ version: string }> {
    void this.settings;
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
      return Promise.reject(new Error("[grok] setup execution mode changed after initialization"));
    }
    this.setupContainerized = containerize;
    this.setupPromise ??= this.prepareHome(containerize);
    return this.setupPromise;
  }

  private async prepareHome(containerize: boolean): Promise<void> {
    const operatorDir = this.opts.homeDir ?? this.sourceEnv().METABENCH_GROK_HOME;
    // Prefer file-backed login (subscription/OIDC ~/.grok/auth.json). Explicit
    // API keys are only a fallback when no auth.json is available — otherwise a
    // shell-exported XAI_API_KEY would silently override SuperGrok credentials.
    const seed = await createHarnessHomeSeed("grok", {
      ...(operatorDir ? { sourceHome: operatorDir } : {}),
      env: this.sourceEnv(),
      copyAuth: true,
    });
    try {
      const hasConfigAuth = await hasGrokHomeAuth(seed.path);
      const explicitAuth = hasGrokExplicitAuth(this.sourceEnv());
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
    void this.settings;
    const containerize = !!input.network?.containerize;
    await this.ensureSetup(containerize);

    const modelId = this.configuredModel().trim();
    const args = buildGrokArgs(input.prompt, modelId, this.opts.extraArgs);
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
      : collectAuthEnv(this.name, this.sourceEnv(), this.opts.authEnv);
    if (this.usingFileAuth) {
      env.XAI_API_KEY = "";
      env.GROK_CODE_XAI_API_KEY = "";
    } else {
      input.secrets.addMany(collectSecretValues(this.name, this.sourceEnv(), this.opts.authEnv));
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

    let sessionsPath: string | undefined;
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
      ...(runHome
        ? {
            cleanup: async () => {
              try {
                sessionsPath = await archiveHarnessSessions({
                  sources: [{
                    srcDir: join(runHome.path, "sessions"),
                    boundRoot: runHome.path,
                  }],
                  destRoot: join(input.env.logDir, "sessions"),
                  secrets: input.secrets,
                  credentialFile: credentialFilePath("grok", runHome.path),
                });
              } finally {
                await runHome.cleanup();
              }
            },
          }
        : {}),
    });
    handle.stdin.end();

    // Stream redacted stdout directly to transcript.ndjson while incrementally
    // parsing NDJSON lines so multi-hundred-MB streams (e.g. image tool outputs)
    // never buffer the full stdout in memory or hit V8's string length limit.
    const parser = new GrokStreamAggregator(modelId);
    const tap = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        parser.push(chunk);
        callback(null, chunk);
      },
    });
    const transcript = createWriteStream(transcriptPath, { flags: "a" });
    let transcriptError: unknown;
    const transcriptDone = pipeline(
      handle.stdout,
      tap,
      createSecretRedactingTransform(input.secrets),
      transcript,
    ).catch((error: unknown) => {
      transcriptError = error;
    });
    let stderrCaptured = "";
    handle.stderr.on("data", (chunk: Buffer) => {
      stderrCaptured += chunk.toString("utf8");
    });

    let launchExit;
    try {
      launchExit = await waitForLaunchExit(handle, input.env.agentTimeoutMs);
    } finally {
      await transcriptDone;
    }
    if (transcriptError) throw transcriptError;
    if (launchExit.spawnError) {
      stderrCaptured += `\nspawn error: ${launchExit.spawnError.message}\n`;
    }
    const wallClockSeconds = Number(process.hrtime.bigint() - start) / 1e9;

    if (stderrCaptured.length > 0) {
      await appendFile(stderrPath, input.secrets.redact(stderrCaptured), "utf8");
    }
    if (launchExit.timedOut) {
      await appendFile(
        stderrPath,
        `[grok] agent timed out after ${Math.round((input.env.agentTimeoutMs ?? 0) / 1000)}s\n`,
        "utf8",
      );
    }

    const usage = parser.finish();
    const finalMessage = usage.finalMessage;
    const maxTurnsDetails = [
      ...(usage.numTurns !== undefined ? [`${usage.numTurns} turns`] : []),
      ...(usage.stopReason ? [`stopReason=${usage.stopReason}`] : []),
    ];
    const maxTurnsMessage = usage.maxTurnsReached
      ? maxTurnsDetails.length > 0
        ? `grok reached max turns limit (${maxTurnsDetails.join(", ")})`
        : "grok reached max turns limit"
      : undefined;
    const completionParse = finalMessage
      ? parseCompletionFromText(finalMessage)
      : { errors: [maxTurnsMessage ?? "agent produced no final message"] };
    if (finalMessage && maxTurnsMessage) {
      completionParse.errors.unshift(maxTurnsMessage);
    }
    if (usage.errorMessage) {
      completionParse.errors.unshift(usage.errorMessage);
    }

    const exitReason: ExitReason = (() => {
      // Ran out of clock. Salvage the workspace as agent_error (never an infra
      // fault) so every harness is penalised identically for a timeout.
      if (launchExit.timedOut) return "agent_error";
      if (usage.isError || usage.maxTurnsReached) return "agent_error";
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
    if (!usage.usageComplete) result.usageComplete = false;
    if (sessionsPath) result.sessionsPath = sessionsPath;
    if (usage.models.length > 0) result.models = usage.models;
    if (finalMessage) result.finalMessage = finalMessage;
    if (completionParse.contract) result.completion = completionParse.contract;
    if (completionParse.errors.length > 0) result.completionErrors = completionParse.errors;
    const extra: Record<string, unknown> = {};
    if (usage.reasoningTokens !== undefined) extra.reasoning_output_tokens = usage.reasoningTokens;
    if (handle.containerImage) {
      extra.harness_image_ref = handle.containerImage.ref;
      extra.harness_image_id = handle.containerImage.id;
    }
    if (Object.keys(extra).length > 0) result.extra = extra;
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
