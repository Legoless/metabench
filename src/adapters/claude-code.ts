import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { appendFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { exec } from "../util/exec.js";
import { parseCompletionFromText } from "./completion.js";
import type { AdapterRunInput, AdapterRunResult, ExitReason, HarnessAdapter } from "./types.js";

export interface ClaudeCodeAdapterOptions {
  model?: string;
  binPath?: string;
  extraArgs?: string[];
}

interface UsageBlock {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}

export class ClaudeCodeAdapter implements HarnessAdapter {
  readonly name = "claude-code";
  private version: string | undefined;
  constructor(private readonly opts: ClaudeCodeAdapterOptions = {}) {}

  private bin(): string {
    return this.opts.binPath ?? process.env.METABENCH_CLAUDE_BIN ?? "claude";
  }

  async describe(): Promise<{ version: string }> {
    if (this.version) return { version: this.version };
    const res = await exec(this.bin(), ["--version"], { timeoutMs: 15_000 });
    const v = res.exitCode === 0 ? res.stdout.trim().split("\n")[0]!.trim() : "";
    this.version = v.length > 0 ? v : "claude-code-cli (version unknown)";
    return { version: this.version };
  }

  async run(input: AdapterRunInput): Promise<AdapterRunResult> {
    const bin = this.bin();
    const model = this.opts.model ?? process.env.METABENCH_CLAUDE_MODEL;
    const args = [
      "-p",
      "--output-format", "stream-json",
      "--verbose",
      "--dangerously-skip-permissions",
      ...(model ? ["--model", model] : []),
      ...(this.opts.extraArgs ?? []),
    ];

    const transcriptPath = join(input.env.logDir, "transcript.ndjson");
    const stderrPath = join(input.env.logDir, "claude-code.stderr.log");
    await mkdir(dirname(transcriptPath), { recursive: true });

    const start = process.hrtime.bigint();
    let tokensIn = 0;
    let tokensOut = 0;
    let cacheReadTokens = 0;
    let cacheCreationTokens = 0;
    let costUsd = 0;
    let modelId: string | undefined;
    let terminalReason: string | undefined;
    let isError = false;
    let timedOut = false;
    let killedForBudget = false;
    let finalMessageText: string | undefined;

    const child = spawn(bin, args, {
      cwd: input.workspaceDir,
      env: { ...process.env, FORCE_COLOR: "0", NO_COLOR: "1" },
      stdio: ["pipe", "pipe", "pipe"],
    });

    child.stdin.write(input.prompt);
    child.stdin.end();

    const transcript = createWriteStream(transcriptPath, { flags: "a" });

    const timeoutMs = Math.max(1, Math.floor(input.budgets.wallClockSeconds * 1000));
    const timeout = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      setTimeout(() => {
        try { child.kill("SIGKILL"); } catch { /* already dead */ }
      }, 5000);
    }, timeoutMs);

    const enforceBudget = (): void => {
      if (input.budgets.tokensIn && tokensIn > input.budgets.tokensIn) killedForBudget = true;
      if (input.budgets.tokensOut && tokensOut > input.budgets.tokensOut) killedForBudget = true;
      if (input.budgets.costUsd && costUsd > input.budgets.costUsd) killedForBudget = true;
      if (killedForBudget) {
        child.kill("SIGTERM");
        setTimeout(() => {
          try { child.kill("SIGKILL"); } catch { /* already dead */ }
        }, 5000);
      }
    };

    const handleLine = (line: string): void => {
      if (line.length === 0) return;
      transcript.write(line + "\n");
      let event: unknown;
      try {
        event = JSON.parse(line);
      } catch {
        return;
      }
      if (!isRecord(event)) return;

      if (event.type === "system" && event.subtype === "init") {
        const m = event.model;
        if (typeof m === "string") modelId = m;
      }

      if (event.type === "assistant" && isRecord(event.message)) {
        const usage = event.message.usage;
        if (isRecord(usage)) {
          const u = usage as UsageBlock;
          if (typeof u.input_tokens === "number") tokensIn = Math.max(tokensIn, u.input_tokens);
          if (typeof u.output_tokens === "number") tokensOut += u.output_tokens;
          if (typeof u.cache_read_input_tokens === "number") {
            cacheReadTokens = Math.max(cacheReadTokens, u.cache_read_input_tokens);
          }
          if (typeof u.cache_creation_input_tokens === "number") {
            cacheCreationTokens = Math.max(cacheCreationTokens, u.cache_creation_input_tokens);
          }
        }
        enforceBudget();
      }

      if (event.type === "result") {
        if (typeof event.total_cost_usd === "number") costUsd = event.total_cost_usd;
        if (typeof event.result === "string") finalMessageText = event.result;
        const usage = event.usage;
        if (isRecord(usage)) {
          if (typeof usage.input_tokens === "number") tokensIn = usage.input_tokens;
          if (typeof usage.output_tokens === "number") tokensOut = usage.output_tokens;
          if (typeof usage.cache_read_input_tokens === "number") cacheReadTokens = usage.cache_read_input_tokens;
          if (typeof usage.cache_creation_input_tokens === "number") cacheCreationTokens = usage.cache_creation_input_tokens;
        }
        if (typeof event.terminal_reason === "string") terminalReason = event.terminal_reason;
        if (event.is_error === true || event.subtype === "error") isError = true;
      }
    };

    let lineBuffer = "";
    child.stdout.on("data", (chunk: Buffer) => {
      lineBuffer += chunk.toString("utf8");
      let nl = lineBuffer.indexOf("\n");
      while (nl >= 0) {
        const line = lineBuffer.slice(0, nl);
        lineBuffer = lineBuffer.slice(nl + 1);
        handleLine(line);
        nl = lineBuffer.indexOf("\n");
      }
    });

    let stderrCaptured = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderrCaptured += chunk.toString("utf8");
    });

    const exitCode = await new Promise<number | null>((resolvePromise) => {
      child.on("close", (code) => resolvePromise(code));
      child.on("error", (err) => {
        stderrCaptured += `\nspawn error: ${(err as Error).message}\n`;
        resolvePromise(null);
      });
    });

    clearTimeout(timeout);
    if (lineBuffer.trim()) handleLine(lineBuffer);
    await new Promise<void>((res) => transcript.end(res));

    const wallClockSeconds = Number(process.hrtime.bigint() - start) / 1e9;

    if (stderrCaptured.length > 0) {
      await appendFile(stderrPath, stderrCaptured, "utf8");
    }

    const exitReason: ExitReason = (() => {
      if (killedForBudget) return "budget_exhausted";
      if (timedOut) return "timeout";
      if (isError) return "agent_error";
      if (exitCode === null) return "crashed";
      if (exitCode !== 0 && terminalReason !== "completed") return "agent_error";
      return "success";
    })();

    const completionParse = finalMessageText
      ? parseCompletionFromText(finalMessageText)
      : { errors: ["agent produced no final message"] };

    const result: AdapterRunResult = {
      exitReason,
      tokensIn,
      tokensOut,
      cacheReadTokens,
      cacheCreationTokens,
      costUsd,
      wallClockSeconds,
      rawTranscriptPath: transcriptPath,
    };
    if (modelId) result.modelId = modelId;
    if (finalMessageText) result.finalMessage = finalMessageText;
    if (completionParse.contract) result.completion = completionParse.contract;
    if (completionParse.errors.length > 0) result.completionErrors = completionParse.errors;
    return result;
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

