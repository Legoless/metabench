import { createWriteStream } from "node:fs";
import { appendFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { parseCompletionFromText } from "./completion.js";
import { ensureComposedAgentImage, resolveHarnessCliVersion } from "./harness-images.js";
import { launchHarness, toLaunchNetwork } from "./launch.js";
import type {
  AdapterRunInput,
  AdapterRunResult,
  DescribeContext,
  ExitReason,
  HarnessAdapter,
} from "./types.js";
import type { DockerImageIdentity } from "../runner/docker.js";

// A token in `command` that, if present, is replaced with the full prompt (and
// stdin is left closed) — for CLIs that take the prompt as an argument rather
// than on stdin. Large prompts should prefer stdin (no ARG_MAX limit).
export const CUSTOM_PROMPT_TOKEN = "{{PROMPT}}";

// Cap the recorded final message so a chatty CLI cannot bloat the result.
const FINAL_MESSAGE_MAX = 8192;

export interface CustomAdapterOptions {
  name: string;
  // argv run inside the composed agent container (working dir /workspace).
  command: string[];
  model?: string;
  instructions?: string;
  // Env var names forwarded (as secrets) into the container in container mode.
  authEnv?: string[];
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
// machine-readable across arbitrary CLIs, so cost is wall-clock only.
export class CustomAdapter implements HarnessAdapter {
  readonly name: string;
  private version: string | undefined;
  private harnessImage: DockerImageIdentity | undefined;

  constructor(private readonly opts: CustomAdapterOptions) {
    this.name = opts.name;
  }

  async describe(ctx?: DescribeContext): Promise<{ version: string }> {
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
    const containerize = !!input.network?.containerize;
    const prompt = this.opts.instructions ? `${this.opts.instructions}\n\n${input.prompt}` : input.prompt;
    const { bin, args, promptInArgv } = planCustomInvocation(this.opts.command, prompt);

    const transcriptPath = join(input.env.logDir, "transcript.log");
    const stderrPath = join(input.env.logDir, "custom.stderr.log");
    await mkdir(dirname(transcriptPath), { recursive: true });

    const env: Record<string, string> = { FORCE_COLOR: "0", NO_COLOR: "1" };
    let secretEnv: Record<string, string> | undefined;
    if (containerize && this.opts.authEnv?.length) {
      secretEnv = {};
      for (const key of this.opts.authEnv) {
        const value = process.env[key];
        if (value) secretEnv[key] = value;
      }
    }

    const start = process.hrtime.bigint();
    let timedOut = false;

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
    if (!promptInArgv) handle.stdin.write(prompt);
    handle.stdin.end();

    const transcript = createWriteStream(transcriptPath, { flags: "a" });
    let stdout = "";
    handle.stdout.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      stdout += text;
      transcript.write(text);
    });
    let stderrCaptured = "";
    handle.stderr.on("data", (chunk: Buffer) => {
      stderrCaptured += chunk.toString("utf8");
    });

    // Agent wall-clock budget is optional: with no budget the run is never timed out.
    const wallClockBudget = input.budgets.wallClockSeconds;
    const timeout =
      wallClockBudget === undefined
        ? undefined
        : setTimeout(() => {
            timedOut = true;
            handle.kill("SIGTERM");
            setTimeout(() => {
              try {
                handle.kill("SIGKILL");
              } catch {
                /* already dead */
              }
            }, 5000);
          }, Math.max(1, Math.floor(wallClockBudget * 1000)));

    const exitCode = await new Promise<number | null>((resolvePromise) => {
      handle.onClose((code) => resolvePromise(code));
      handle.onError((err) => {
        stderrCaptured += `\nspawn error: ${err.message}\n`;
        resolvePromise(null);
      });
    });

    clearTimeout(timeout);
    await new Promise<void>((res) => transcript.end(res));
    const wallClockSeconds = Number(process.hrtime.bigint() - start) / 1e9;

    if (stderrCaptured.length > 0) await appendFile(stderrPath, stderrCaptured, "utf8");

    const exitReason: ExitReason = (() => {
      if (timedOut) return "timeout";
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

    const result: AdapterRunResult = {
      exitReason,
      tokensIn: 0,
      tokensOut: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      // A generic custom CLI has no standard machine-readable usage; cost is
      // wall-clock only. modelId (from the profile) still labels the report row.
      costUsd: 0,
      wallClockSeconds,
      rawTranscriptPath: transcriptPath,
    };
    if (this.opts.model) result.modelId = this.opts.model;
    if (finalMessage) result.finalMessage = finalMessage;
    if (completionParse.contract) result.completion = completionParse.contract;
    if (completionParse.errors.length > 0) result.completionErrors = completionParse.errors;
    if (handle.containerImage) {
      result.extra = {
        harness_image_ref: handle.containerImage.ref,
        harness_image_id: handle.containerImage.id,
      };
    }
    return result;
  }
}
