import { appendFile, glob, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { DockerImageIdentity } from "../runner/docker.js";
import type { HarnessExecutionSettings } from "../results/schema.js";
import { parseCompletionFromText } from "./completion.js";
import { requireEffort } from "./effort.js";
import { ensureComposedAgentImage, resolveHarnessCliVersion } from "./harness-images.js";
import { archiveHarnessSessions } from "./session-archive.js";
import {
  cloneHarnessHome,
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

const CONTAINER_KIMI_HOME = "/harness-kimicode-home";
const DEFAULT_MODEL = "kimi-k3";
const ENV_MODEL_ALIAS = "__kimi_env_model__";
const K3_MAX_CONTEXT_SIZE = "1000000";

// https://www.kimi.com/code/docs/en/kimi-code-cli/configuration/env-vars
const KIMI_EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;
// Kimi Code retries 500/502/503/504/529 and then exits. HTTP 520 and 524 can
// instead escape as non-retryable provider.api_error failures and end long
// max-effort runs. Resume only those gateway statuses; a credit or auth failure
// still stops the run. An empty gateway response reads "520 status code (no body)"
// in Kimi Code 2.3 and "HTTP 520" in 2.11.
const KIMI_GATEWAY_ERROR = /provider\.api_error: (?:(520|524) status code|HTTP (520|524)\b)/;
const KIMI_GATEWAY_BACKOFF_MS = [15_000, 30_000, 60_000] as const;

export const KIMI_GATEWAY_RESUME_PROMPT =
  "The previous model request failed with a transient provider gateway error before a response arrived. Continue the same task from this session and the current workspace. Do not restart from scratch.";

function kimiGatewayStatus(text: string): "520" | "524" | undefined {
  const match = KIMI_GATEWAY_ERROR.exec(text);
  return (match?.[1] ?? match?.[2]) as "520" | "524" | undefined;
}

function kimiGatewayBackoffMs(resumeIndex: number, env: NodeJS.ProcessEnv): number {
  const override = env.METABENCH_KIMICODE_GATEWAY_BACKOFF_MS;
  if (override !== undefined && override.trim() !== "") {
    const parsed = Number(override);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return KIMI_GATEWAY_BACKOFF_MS[Math.min(Math.max(resumeIndex, 0), KIMI_GATEWAY_BACKOFF_MS.length - 1)] ?? 60_000;
}

function sleepMs(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function envModelConfig(effort: string): string {
  return `
[thinking]
enabled = true
effort = "${effort}"
`;
}

export interface KimicodeAdapterOptions {
  model?: string;
  baseUrl?: string;
  providerType?: "kimi" | "openai" | "anthropic";
  binPath?: string;
  extraArgs?: string[];
  env?: NodeJS.ProcessEnv;
  name?: string;
  authEnv?: string[];
}

export interface KimiUsageSummary {
  tokensIn: number;
  tokensOut: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  models: AdapterModelUsage[];
  usageComplete: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function parseKimiJsonLines(text: string): Record<string, unknown>[] {
  const events: Record<string, unknown>[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const event: unknown = JSON.parse(line);
      if (isRecord(event)) events.push(event);
    } catch {
      // Kimi may mix non-JSON diagnostics into a failed stream; keep parsing.
    }
  }
  return events;
}

export function extractKimiFinalMessage(text: string): string | undefined {
  let finalMessage: string | undefined;
  for (const event of parseKimiJsonLines(text)) {
    if (event.role === "assistant" && typeof event.content === "string" && event.content.length > 0) {
      finalMessage = event.content;
    }
  }
  return finalMessage;
}

function isUsageCount(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function usageValue(usage: Record<string, unknown>, key: string): number {
  const value = usage[key];
  return isUsageCount(value) ? value : 0;
}

function optionalUsageCountValid(usage: Record<string, unknown>, key: string): boolean {
  return !Object.prototype.hasOwnProperty.call(usage, key) || isUsageCount(usage[key]);
}

export function aggregateKimiUsage(
  events: readonly Record<string, unknown>[],
  fallbackModel = DEFAULT_MODEL,
): KimiUsageSummary {
  const byModel = new Map<string, Omit<AdapterModelUsage, "modelId">>();
  let validTurnUsageSeen = false;
  let invalidTurnUsageSeen = false;

  for (const event of events) {
    if (event.type !== "usage.record" || event.usageScope !== "turn") continue;
    if (!isRecord(event.usage)) {
      invalidTurnUsageSeen = true;
      continue;
    }
    if (!isUsageCount(event.usage.inputOther) || !isUsageCount(event.usage.output)) {
      invalidTurnUsageSeen = true;
      continue;
    }
    validTurnUsageSeen = true;
    if (
      !optionalUsageCountValid(event.usage, "inputCacheRead") ||
      !optionalUsageCountValid(event.usage, "inputCacheCreation")
    ) {
      invalidTurnUsageSeen = true;
    }
    const reportedModel = typeof event.model === "string" && event.model.length > 0
      ? event.model
      : fallbackModel;
    const model = reportedModel === ENV_MODEL_ALIAS ? fallbackModel : reportedModel;
    const current = byModel.get(model) ?? {
      tokensIn: 0,
      tokensOut: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
    };
    current.tokensIn += usageValue(event.usage, "inputOther");
    current.tokensOut += usageValue(event.usage, "output");
    current.cacheReadTokens += usageValue(event.usage, "inputCacheRead");
    current.cacheCreationTokens += usageValue(event.usage, "inputCacheCreation");
    byModel.set(model, current);
  }

  const models = [...byModel]
    .map(([modelId, usage]) => ({ modelId, ...usage }))
    .sort((a, b) => a.modelId.localeCompare(b.modelId));
  return models.reduce<KimiUsageSummary>(
    (total, usage) => ({
      tokensIn: total.tokensIn + usage.tokensIn,
      tokensOut: total.tokensOut + usage.tokensOut,
      cacheReadTokens: total.cacheReadTokens + usage.cacheReadTokens,
      cacheCreationTokens: total.cacheCreationTokens + usage.cacheCreationTokens,
      models,
      usageComplete: validTurnUsageSeen && !invalidTurnUsageSeen,
    }),
    {
      tokensIn: 0,
      tokensOut: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      models,
      usageComplete: validTurnUsageSeen && !invalidTurnUsageSeen,
    },
  );
}

export class KimicodeAdapter implements HarnessAdapter {
  readonly name: string;
  private version: string | undefined;
  private kimiHome: string | undefined;
  private homeSeed: HarnessHomeSeed | undefined;
  private setupPromise: Promise<void> | undefined;
  private setupContainerized: boolean | undefined;
  private harnessImage: DockerImageIdentity | undefined;

  constructor(private readonly opts: KimicodeAdapterOptions = {}) {
    this.name = opts.name ?? "kimicode";
    void this.settings;
  }

  get settings(): HarnessExecutionSettings {
    if (this.opts.extraArgs?.some((arg) => /^(?:--config|--config-file|--settings|--set|--effort|--thinking|--no-thinking)(?:=|$)/.test(arg))) {
      throw new Error(`[${this.name}] effort cannot be resolved with config or thinking overrides`);
    }
    const override = this.sourceEnv().KIMI_MODEL_THINKING_EFFORT;
    return { effort: requireEffort(override === undefined ? "max" : override.trim(), KIMI_EFFORT_LEVELS, this.name) };
  }

  private sourceEnv(): NodeJS.ProcessEnv {
    return this.opts.env ?? process.env;
  }

  private bin(): string {
    return this.opts.binPath ?? this.sourceEnv().METABENCH_KIMICODE_BIN ?? "kimi";
  }

  private configuredModel(): string {
    return this.opts.model ?? this.sourceEnv().METABENCH_KIMICODE_MODEL ?? this.sourceEnv().KIMI_MODEL_NAME ?? DEFAULT_MODEL;
  }

  private configuredBaseUrl(): string | undefined {
    const envBaseUrl = this.sourceEnv().KIMI_MODEL_BASE_URL?.trim();
    if (envBaseUrl) return envBaseUrl;
    // A provider-only env override selects that provider's own default base;
    // retaining the profile base would create a mismatched protocol/endpoint.
    if (this.sourceEnv().KIMI_MODEL_PROVIDER_TYPE?.trim()) return undefined;
    return this.opts.baseUrl?.trim() || undefined;
  }

  private configuredProviderType(): string | undefined {
    return this.sourceEnv().KIMI_MODEL_PROVIDER_TYPE?.trim() || this.opts.providerType?.trim() || undefined;
  }

  async describe(ctx?: DescribeContext): Promise<{ version: string }> {
    void this.settings;
    const containerize = !!ctx?.network && (ctx.network.mode !== "open" || !!ctx.network.sandbox);
    if (containerize && !this.harnessImage) {
      if (!ctx?.agentImage) {
        throw new Error(
          "[kimicode] containerized run requires the benchmark agent-stage image " +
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
      return Promise.reject(new Error("[kimicode] setup execution mode changed after initialization"));
    }
    this.setupContainerized = containerize;
    this.setupPromise ??= this.prepareHome();
    return this.setupPromise;
  }

  private async prepareHome(): Promise<void> {
    const seed = await createHarnessHomeSeed("kimicode", {
      copyAuth: false,
      env: this.sourceEnv(),
    });
    try {
      if (!this.sourceEnv().KIMI_MODEL_API_KEY?.trim()) {
        throw new Error(
          "[kimicode] KIMI_MODEL_API_KEY is required. Kimi Code subscription/OAuth credentials " +
            "are not forwarded because Kimi's subscription terms prohibit non-interactive batch use.",
        );
      }
      const baseUrl = this.configuredBaseUrl();
      if (baseUrl) {
        let host: string;
        try {
          host = new URL(baseUrl).hostname.toLowerCase();
        } catch {
          throw new Error("[kimicode] KIMI_MODEL_BASE_URL must be a valid URL");
        }
        const url = new URL(baseUrl);
        if (!["http:", "https:"].includes(url.protocol) || !url.hostname) {
          throw new Error("[kimicode] KIMI_MODEL_BASE_URL must be an HTTP(S) URL");
        }
        if (host === "api.kimi.com") {
          throw new Error(
            "[kimicode] api.kimi.com is the subscription-backed Kimi Code endpoint and cannot be " +
              "used for non-interactive Metabench runs; use an automation-permitted API or local deployment",
          );
        }
      }
      process.stderr.write(`[kimicode] setup: isolated env-model API configuration (${this.settings.effort} thinking)\n`);
      await writeFile(join(seed.path, "config.toml"), envModelConfig(this.settings.effort), { encoding: "utf8", mode: 0o600 });
      this.homeSeed = seed;
      this.kimiHome = seed.path;
    } catch (error) {
      await seed.cleanup();
      throw error;
    }
  }

  async run(input: AdapterRunInput): Promise<AdapterRunResult> {
    const settings = this.settings;
    const containerize = !!input.network?.containerize;
    await this.ensureSetup(containerize);

    const configuredModel = this.configuredModel();
    const launchModel = ENV_MODEL_ALIAS;
    const modelId = configuredModel.trim();
    const transcriptPath = join(input.env.logDir, "transcript.ndjson");
    const stderrPath = join(input.env.logDir, "kimicode.stderr.log");
    await mkdir(dirname(transcriptPath), { recursive: true });

    const secretEnv = collectAuthEnv(this.name, this.sourceEnv(), this.opts.authEnv);
    secretEnv.KIMI_MODEL_NAME = modelId;
    const baseUrl = this.configuredBaseUrl();
    if (baseUrl) secretEnv.KIMI_MODEL_BASE_URL = baseUrl;
    const providerType = this.configuredProviderType();
    if (providerType) secretEnv.KIMI_MODEL_PROVIDER_TYPE = providerType;
    secretEnv.KIMI_MODEL_THINKING_EFFORT = settings.effort;
    if (!secretEnv.KIMI_MODEL_MAX_CONTEXT_SIZE && modelId.toLowerCase() === DEFAULT_MODEL) {
      secretEnv.KIMI_MODEL_MAX_CONTEXT_SIZE = K3_MAX_CONTEXT_SIZE;
    }
    input.secrets.addMany(collectSecretValues(this.name, this.sourceEnv(), this.opts.authEnv));
    const runHome = this.kimiHome
      ? await cloneHarnessHome(this.kimiHome, "kimicode")
      : undefined;
    if (runHome) {
      input.secrets.add(runHome.path);
      try {
        await writeFile(join(runHome.path, "config.toml"), envModelConfig(settings.effort), { encoding: "utf8", mode: 0o600 });
      } catch (error) {
        await runHome.cleanup();
        throw error;
      }
    }
    let usage: KimiUsageSummary = {
      tokensIn: 0,
      tokensOut: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      models: [],
      usageComplete: false,
    };
    const configMounts: ConfigMount[] = [];
    const env: Record<string, string> = {
      FORCE_COLOR: "0",
      NO_COLOR: "1",
      CI: "1",
      KIMI_DISABLE_TELEMETRY: "1",
      KIMI_CODE_NO_AUTO_UPDATE: "1",
    };
    if (containerize && runHome) {
      configMounts.push({ hostDir: runHome.path, containerDir: CONTAINER_KIMI_HOME });
      env.KIMI_CODE_HOME = CONTAINER_KIMI_HOME;
    } else if (runHome) {
      env.KIMI_CODE_HOME = runHome.path;
    }

    const start = process.hrtime.bigint();
    const budgetMs = input.env.agentTimeoutMs;
    const deadline = budgetMs !== undefined && budgetMs > 0 ? Date.now() + budgetMs : undefined;
    let stdoutCaptured = "";
    let stderrCaptured = "";
    let timedOut = false;
    let exitCode: number | null = null;
    let containerImage = this.harnessImage;
    let resume = false;
    let resumes = 0;
    let sessionsPath: string | undefined;
    let homeReleased = false;
    const releaseHome = async (): Promise<void> => {
      if (!runHome || homeReleased) return;
      homeReleased = true;
      try {
        sessionsPath = await archiveHarnessSessions({
          sources: [{
            srcDir: join(runHome.path, "sessions"),
            boundRoot: runHome.path,
          }],
          destRoot: join(input.env.logDir, "sessions"),
          secrets: input.secrets,
        });
        usage = await readKimiUsage(runHome.path, modelId);
      } finally {
        await runHome.cleanup();
      }
    };

    try {
      for (;;) {
        const beforeLaunch = deadline === undefined ? undefined : deadline - Date.now();
        if (beforeLaunch !== undefined && beforeLaunch <= 0) {
          timedOut = true;
          break;
        }
        const handle = await launchHarness({
          bin: containerize ? "kimi" : this.bin(),
          args: [
            ...(this.opts.extraArgs ?? []),
            // Keep the fixed env-model alias after profile extras so a duplicate
            // model option cannot route a benchmark back to a managed subscription.
            ...(resume ? ["--continue"] : []),
            "-m", launchModel,
            "-p", resume ? KIMI_GATEWAY_RESUME_PROMPT : input.prompt,
            "--output-format", "stream-json",
          ],
          env,
          ...(Object.keys(secretEnv).length ? { secretEnv } : {}),
          workspaceDir: input.workspaceDir,
          network: toLaunchNetwork(input.network),
          ...(this.harnessImage ? { image: this.harnessImage } : {}),
          ...(configMounts.length ? { configMounts } : {}),
        });
        handle.stdin.end();
        if (handle.containerImage) containerImage = handle.containerImage;

        let attemptStdout = "";
        let attemptStderr = "";
        handle.stdout.on("data", (chunk: Buffer) => {
          attemptStdout += chunk.toString("utf8");
        });
        handle.stderr.on("data", (chunk: Buffer) => {
          attemptStderr += chunk.toString("utf8");
        });

        const remainingMs = deadline === undefined ? undefined : Math.max(1, deadline - Date.now());
        const launchExit = await waitForLaunchExit(handle, remainingMs);
        stdoutCaptured += attemptStdout;
        stderrCaptured += attemptStderr;
        if (launchExit.spawnError) {
          stderrCaptured += `\nspawn error: ${launchExit.spawnError.message}\n`;
        }
        exitCode = launchExit.code;
        if (launchExit.timedOut || launchExit.spawnError || launchExit.code === null || launchExit.code === 0) {
          timedOut = launchExit.timedOut === true;
          break;
        }
        const gatewayStatus = kimiGatewayStatus(attemptStderr) ?? kimiGatewayStatus(attemptStdout);
        if (!gatewayStatus) break;

        const delayMs = kimiGatewayBackoffMs(resumes, this.sourceEnv());
        const pausedMs = deadline === undefined ? delayMs : Math.min(delayMs, Math.max(0, deadline - Date.now()));
        if (deadline !== undefined && pausedMs <= 0) {
          timedOut = true;
          break;
        }
        resumes += 1;
        stderrCaptured += `[kimicode] HTTP ${gatewayStatus} from the provider; resuming the same session in ${Math.round(pausedMs / 1000)}s (resume ${resumes})\n`;
        await sleepMs(pausedMs);
        if (deadline !== undefined && Date.now() >= deadline) {
          timedOut = true;
          break;
        }
        resume = true;
      }
    } finally {
      await releaseHome();
    }

    const wallClockSeconds = Number(process.hrtime.bigint() - start) / 1e9;

    await writeFile(transcriptPath, input.secrets.redact(stdoutCaptured), "utf8");
    if (stderrCaptured.length > 0) {
      await appendFile(stderrPath, input.secrets.redact(stderrCaptured), "utf8");
    }
    if (timedOut) {
      await appendFile(
        stderrPath,
        `[kimicode] agent timed out after ${Math.round((budgetMs ?? 0) / 1000)}s\n`,
        "utf8",
      );
    }

    const finalMessage = extractKimiFinalMessage(stdoutCaptured);
    const completionParse = finalMessage
      ? parseCompletionFromText(finalMessage)
      : { errors: ["agent produced no final message"] };
    // A timeout is the agent running out of clock, not an infra fault: grade the
    // salvaged workspace so every harness is penalised identically.
    const exitReason: ExitReason = timedOut
      ? "agent_error"
      : exitCode === null
        ? "crashed"
        : exitCode === 0
          ? "success"
          : "agent_error";

    const result: AdapterRunResult = {
      exitReason,
      tokensIn: usage.tokensIn,
      tokensOut: usage.tokensOut,
      cacheReadTokens: usage.cacheReadTokens,
      cacheCreationTokens: usage.cacheCreationTokens,
      costUsd: 0,
      costUsdAvailable: false,
      wallClockSeconds,
      modelId,
      rawTranscriptPath: transcriptPath,
    };
    if (!usage.usageComplete || exitReason !== "success") result.usageComplete = false;
    if (sessionsPath) result.sessionsPath = sessionsPath;
    if (usage.models.length > 0) result.models = usage.models;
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
    this.kimiHome = undefined;
    this.setupPromise = undefined;
    this.setupContainerized = undefined;
  }
}

async function readKimiUsage(home: string, fallbackModel: string): Promise<KimiUsageSummary> {
  const events: Record<string, unknown>[] = [];
  for await (const path of glob(join(home, "sessions", "**", "wire.jsonl"))) {
    events.push(...parseKimiJsonLines(await readFile(path, "utf8")));
  }
  return aggregateKimiUsage(events, fallbackModel);
}
