import { appendFile, lstat, mkdir, readFile, rm, rmdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { parseCompletionFromText } from "./completion.js";
import { ensureComposedAgentImage, resolveHarnessCliVersion } from "./harness-images.js";
import { launchHarness, toLaunchNetwork, waitForLaunchExit } from "./launch.js";
import type {
  AdapterRunInput,
  AdapterRunResult,
  DescribeContext,
  ExitReason,
  HarnessAdapter,
} from "./types.js";
import type { DockerImageIdentity } from "../runner/docker.js";
import { HarnessExecutionSettingsSchema, RunMetricsSchema, type HarnessEffort, type HarnessExecutionSettings } from "../results/schema.js";
import { requireEffort } from "./effort.js";
import { parseDotenv } from "../util/dotenv.js";
import { isSafeRawSecret, isSensitiveName } from "./secrets.js";
import { archiveHarnessSessions } from "./session-archive.js";

// A token in `command` that, if present, is replaced with the full prompt (and
// stdin is left closed) — for CLIs that take the prompt as an argument rather
// than on stdin. Large prompts should prefer stdin (no ARG_MAX limit).
export const CUSTOM_PROMPT_TOKEN = "{{PROMPT}}";

// Cap the recorded final message so a chatty CLI cannot bloat the result.
const FINAL_MESSAGE_MAX = 8192;
const RUN_JSON_DIR = ".metabench";
const RUN_JSON_BASENAME = "run.json";
const RUN_SESSIONS_BASENAME = "sessions";

export interface CustomAdapterOptions {
  name: string;
  // argv run inside the composed agent container (working dir /workspace).
  command: string[];
  model?: string;
  effort?: HarnessEffort;
  // Env var names forwarded to the harness without exposing values in argv.
  authEnv?: string[];
  // Dotenv values forwarded to the harness. Resolved before adapter construction.
  envFile?: string;
}

export async function customHarnessEnv(
  envFile: string | undefined,
  authEnv: string[] | undefined,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Record<string, string>> {
  let values: Record<string, string> = {};
  if (envFile) {
    try {
      values = parseDotenv(await readFile(envFile, "utf8"));
    } catch (error) {
      throw new Error(`[custom] envFile is not readable: ${envFile}: ${(error as Error).message}`);
    }
  }
  for (const key of authEnv ?? []) {
    const value = env[key];
    if (value !== undefined) values[key] = value;
  }
  return values;
}

// Declared authEnv values are always secrets (a value too short to scrub fails
// loudly). An undeclared envFile key that merely looks sensitive by name
// (MAX_OUTPUT_TOKENS=32000, SORT_KEY=name) is scrubbed only when its value is
// safe to scrub, rather than aborting every run.
export function customHarnessSecretValues(
  env: Record<string, string>,
  authEnv: readonly string[] = [],
): string[] {
  const declared = new Set(authEnv);
  return Object.entries(env)
    .filter(([key, value]) => declared.has(key) || (isSensitiveName(key) && isSafeRawSecret(value)))
    .map(([, value]) => value);
}

// The invocation plan for a custom harness: how the prompt is delivered. Pure so
// it is unit-tested without Docker (like the launch.ts arg builders).
export interface CustomInvocation {
  bin: string;
  args: string[];
  // When false, the prompt is piped to the CLI's stdin.
  promptInArgv: boolean;
}

export function planCustomInvocation(command: string[], prompt: string): CustomInvocation {
  if (command.length === 0) throw new Error("[custom] command must be a non-empty argv");
  const promptInArgv = command.some((part) => part.includes(CUSTOM_PROMPT_TOKEN));
  const substituted = command.map((part) => part.split(CUSTOM_PROMPT_TOKEN).join(prompt));
  const [bin, ...args] = substituted;
  return { bin: bin!, args, promptInArgv };
}

// A fully custom harness: Metabench built the composed agent image FROM the
// profile's own Dockerfile (in describe()) and here runs the profile's `command`
// inside it. Correctness is graded the same as any harness — the CLI must print
// the Metabench completion JSON block to stdout. Token/dollar usage is not
// machine-readable across arbitrary CLIs; a bundle that wants it reported writes
// the canonical token/cost payload to $METABENCH_RUN (cost_usd optional — omit
// it when the CLI has no dollar figure; the run then records cost unavailable,
// not zero). Without one, cost is wall-clock only.
export class CustomAdapter implements HarnessAdapter {
  readonly name: string;
  private version: string | undefined;
  private harnessImage: DockerImageIdentity | undefined;

  constructor(private readonly opts: CustomAdapterOptions) {
    this.name = opts.name;
    void this.settings;
  }

  get settings(): HarnessExecutionSettings {
    return { effort: requireEffort(this.opts.effort, HarnessExecutionSettingsSchema.shape.effort.options, this.name) };
  }

  async describe(ctx?: DescribeContext): Promise<{ version: string }> {
    void this.settings;
    const containerize = !!ctx?.network && (ctx.network.mode !== "open" || !!ctx.network.sandbox);
    if (containerize && !this.harnessImage) {
      if (!ctx?.agentImage) {
        throw new Error(
          "[custom] containerized run requires the benchmark agent-stage image " +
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
    if (!this.version) this.version = resolveHarnessCliVersion(this.name, process.env);
    return { version: this.version };
  }

  async run(input: AdapterRunInput): Promise<AdapterRunResult> {
    void this.settings;
    const containerize = !!input.network?.containerize;
    const { bin, args, promptInArgv } = planCustomInvocation(this.opts.command, input.prompt);

    const transcriptPath = join(input.env.logDir, "transcript.log");
    const stderrPath = join(input.env.logDir, "custom.stderr.log");
    await mkdir(dirname(transcriptPath), { recursive: true });

    // The harness writes canonical metrics to a reserved workspace path so the
    // container copy-back brings run.json to the adapter without colliding with
    // benchmark output files.
    const runJsonDir = join(input.workspaceDir, RUN_JSON_DIR);
    const runJsonHostPath = join(runJsonDir, RUN_JSON_BASENAME);
    const runSessionsHostPath = join(runJsonDir, RUN_SESSIONS_BASENAME);
    await mkdir(runJsonDir, { recursive: true });
    const env: Record<string, string> = {
      FORCE_COLOR: "0",
      NO_COLOR: "1",
      METABENCH_RUN: containerize
        ? `/workspace/${RUN_JSON_DIR}/${RUN_JSON_BASENAME}`
        : runJsonHostPath,
      METABENCH_SESSIONS_DIR: containerize
        ? `/workspace/${RUN_JSON_DIR}/${RUN_SESSIONS_BASENAME}`
        : runSessionsHostPath,
      // The profile model (and `metabench run --model`) so a wrapper can pass
      // it to a CLI whose argv is fixed in harness.json.
      ...(this.opts.model ? { METABENCH_HARNESS_MODEL: this.opts.model } : {}),
    };
    const customEnv = await customHarnessEnv(this.opts.envFile, this.opts.authEnv);
    const secretEnv = Object.keys(customEnv).length ? customEnv : undefined;
    input.secrets.addMany(customHarnessSecretValues(customEnv, this.opts.authEnv));

    const start = process.hrtime.bigint();

    const handle = await launchHarness({
      bin,
      args,
      env,
      ...(secretEnv && Object.keys(secretEnv).length ? { secretEnv } : {}),
      workspaceDir: input.workspaceDir,
      network: toLaunchNetwork(input.network),
      ...(this.harnessImage ? { image: this.harnessImage } : {}),
    });

    // stdin carries the prompt unless the command took it as an argv token.
    if (!promptInArgv) handle.stdin.write(input.prompt);
    handle.stdin.end();

    let stdout = "";
    handle.stdout.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      stdout += text;
    });
    let stderrCaptured = "";
    handle.stderr.on("data", (chunk: Buffer) => {
      stderrCaptured += chunk.toString("utf8");
    });

    const launchExit = await waitForLaunchExit(handle, input.env.agentTimeoutMs);
    const exitCode = launchExit.code;
    if (launchExit.spawnError) {
      stderrCaptured += `\nspawn error: ${launchExit.spawnError.message}\n`;
    }

    const wallClockSeconds = Number(process.hrtime.bigint() - start) / 1e9;

    await writeFile(transcriptPath, input.secrets.redact(stdout), "utf8");
    if (stderrCaptured.length > 0) await appendFile(stderrPath, input.secrets.redact(stderrCaptured), "utf8");
    if (launchExit.timedOut) {
      await appendFile(
        stderrPath,
        `[custom] agent timed out after ${Math.round((input.env.agentTimeoutMs ?? 0) / 1000)}s\n`,
        "utf8",
      );
    }

    const exitReason: ExitReason = (() => {
      // Ran out of clock. Salvage the workspace as agent_error (never an infra
      // fault) so every harness is penalised identically for a timeout.
      if (launchExit.timedOut) return "agent_error";
      if (exitCode === null) return "crashed";
      if (exitCode !== 0) return "agent_error";
      return "success";
    })();

    // The completion contract is harness-agnostic: parse it from everything the
    // CLI printed to stdout (last valid JSON block wins, by prompt convention).
    const completionParse = stdout
      ? parseCompletionFromText(stdout)
      : { errors: ["agent produced no stdout"] };
    const finalMessage = completionParse.raw ?? (stdout.trim() ? stdout.trim().slice(-FINAL_MESSAGE_MAX) : undefined);

    // Read the optional run.json and sessions/, then remove them before the
    // workspace diff and grading. lstat prevents following an agent-controlled
    // symlink on the host. Malformed metrics do not affect correctness; cost
    // stays wall-clock only and the warning remains in the harness log.
    let usage: ReturnType<typeof RunMetricsSchema.parse> | undefined;
    let sessionsPath: string | undefined;
    const runDirStat = await lstat(runJsonDir).catch(() => undefined);
    if (runDirStat?.isDirectory() && !runDirStat.isSymbolicLink()) {
      const runJsonStat = await lstat(runJsonHostPath).catch(() => undefined);
      if (runJsonStat) {
        try {
          if (!runJsonStat.isFile()) throw new Error("run.json path is not a regular file");
          let raw: unknown;
          try {
            raw = JSON.parse(await readFile(runJsonHostPath, "utf8"));
          } catch (e) {
            throw new Error(`run.json is not valid JSON: ${(e as Error).message}`);
          }
          const parsed = RunMetricsSchema.safeParse(raw);
          if (!parsed.success) throw new Error(`run.json violates the contract: ${parsed.error.message}`);
          usage = parsed.data;
        } catch (e) {
          process.stderr.write(
            `[${this.name}] WARNING: ${input.secrets.redact((e as Error).message)} — cost stays wall-clock only\n`,
          );
        }
      }
      sessionsPath = await archiveHarnessSessions({
        sources: [{
          srcDir: runSessionsHostPath,
          boundRoot: input.workspaceDir,
        }],
        destRoot: join(input.env.logDir, "sessions"),
        secrets: input.secrets,
      });
      await rm(runJsonHostPath, { recursive: true, force: true });
      await rm(runSessionsHostPath, { recursive: true, force: true });
      await rmdir(runJsonDir).catch(() => {});
    } else if (runDirStat) {
      await rm(runJsonDir, { force: true });
    }

    const result: AdapterRunResult = {
      exitReason,
      tokensIn: usage?.tokens_in ?? 0,
      tokensOut: usage?.tokens_out ?? 0,
      cacheReadTokens: usage?.cache_read_tokens ?? 0,
      cacheCreationTokens: usage?.cache_creation_tokens ?? 0,
      // Without a usage report — or one that omits cost_usd — a generic custom
      // CLI has no machine-readable dollar cost; the zero is a canonical
      // placeholder, not a free run. modelId (from the profile) still labels
      // the report row.
      costUsd: usage?.cost_usd ?? 0,
      wallClockSeconds,
      rawTranscriptPath: transcriptPath,
    };
    if (usage?.cost_usd === undefined) result.costUsdAvailable = false;
    if (!usage) result.usageComplete = false;
    else if (usage.usage_complete !== undefined) result.usageComplete = usage.usage_complete;
    // A killed run's usage file is whatever the CLI had flushed before the
    // deadline, so it is partial by construction — never a genuine total. (This
    // only became reachable once a timeout stopped throwing.)
    if (launchExit.timedOut) {
      result.usageComplete = false;
      result.costUsdAvailable = false;
    }
    if (usage?.models?.length) {
      result.models = usage.models.map((model) => ({
        modelId: model.model,
        tokensIn: model.tokens_in,
        tokensOut: model.tokens_out,
        cacheReadTokens: model.cache_read_tokens,
        cacheCreationTokens: model.cache_creation_tokens,
        ...(model.cost_usd === undefined ? {} : { costUsd: model.cost_usd }),
      }));
    }
    if (this.opts.model) result.modelId = this.opts.model;
    if (sessionsPath) result.sessionsPath = sessionsPath;
    if (finalMessage) result.finalMessage = finalMessage;
    if (completionParse.contract) result.completion = completionParse.contract;
    if (completionParse.errors.length > 0) result.completionErrors = completionParse.errors;
    if (handle.containerImage) {
      result.extra = {
        ...(result.extra ?? {}),
        harness_image_ref: handle.containerImage.ref,
        harness_image_id: handle.containerImage.id,
      };
    }
    return input.secrets.redactValue(result);
  }
}
