#!/usr/bin/env node
/**
 * Headless Cursor Agent wrapper for Metabench.
 *
 * Reads the task prompt on stdin, runs `cursor-agent -p` so file edits are
 * applied, prints the assistant's final text (the completion contract) to
 * stdout, and writes token usage to $METABENCH_RUN when the CLI reports it.
 * Cursor does not emit a machine-readable dollar figure, so cost_usd is omitted.
 */

import { spawn } from "node:child_process";
import { lstat, mkdir, rm, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

const DEFAULT_MODEL = "grok-4.7-xhigh";
const USAGE_KEYS = ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens"];

const isPlainObject = (value) =>
  typeof value === "object" && value !== null && !Array.isArray(value);

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function runCursorAgent(prompt, model) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn("cursor-agent", [
      "-p",
      "--force",
      "--trust",
      "--sandbox",
      "disabled",
      "--output-format",
      "json",
      "--model",
      model,
    ]);
    const stdoutChunks = [];
    const stderrChunks = [];
    child.stdout.on("data", (chunk) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk) => stderrChunks.push(chunk));
    child.on("error", rejectRun);
    child.stdin.on("error", () => {});
    child.on("close", (code) => {
      resolveRun({
        code: code ?? 1,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
      });
    });
    child.stdin.end(prompt, "utf8");
  });
}

function parseResult(stdout) {
  const raw = stdout.trim();
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

async function removeReservedPath(envName) {
  const target = (process.env[envName] ?? "").trim();
  if (!target) return;
  try {
    const stat = await lstat(target);
    if (stat.isDirectory()) {
      await rm(target, { recursive: true, force: true });
    } else {
      await unlink(target);
    }
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }
}

async function writeSessionResponse(stdout) {
  const rawDest = (process.env.METABENCH_SESSIONS_DIR ?? "").trim();
  if (!rawDest || !stdout.trim()) return;
  try {
    await mkdir(rawDest, { recursive: true });
    await writeFile(join(rawDest, "response.json"), stdout, "utf8");
  } catch {
    // Diagnostic session staging is best-effort and must not mask run completion.
  }
}

function nonnegative(value) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new RangeError("usage field is not a finite nonnegative number");
  }
  return value;
}

async function writeUsage(payload, model) {
  const target = (process.env.METABENCH_RUN ?? "").trim();
  if (!target || !isPlainObject(payload)) return;
  const usage = payload.usage;
  if (!isPlainObject(usage) || USAGE_KEYS.some((key) => !Object.hasOwn(usage, key))) {
    return;
  }
  let tokensIn;
  let tokensOut;
  let cacheRead;
  let cacheWrite;
  try {
    tokensIn = nonnegative(usage.inputTokens);
    tokensOut = nonnegative(usage.outputTokens);
    cacheRead = nonnegative(usage.cacheReadTokens);
    cacheWrite = nonnegative(usage.cacheWriteTokens);
  } catch {
    return;
  }

  const body = {
    tokens_in: tokensIn,
    tokens_out: tokensOut,
    cache_read_tokens: cacheRead,
    cache_creation_tokens: cacheWrite,
    models: [
      {
        model,
        tokens_in: tokensIn,
        tokens_out: tokensOut,
        cache_read_tokens: cacheRead,
        cache_creation_tokens: cacheWrite,
      },
    ],
  };
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, JSON.stringify(body), "utf8");
}

async function main() {
  const prompt = await readStdin();
  if (!prompt.trim()) {
    process.stderr.write("metabench-cursor: empty prompt\n");
    return 1;
  }
  if (!(process.env.CURSOR_API_KEY ?? "").trim()) {
    process.stderr.write("metabench-cursor: CURSOR_API_KEY is not set\n");
    return 1;
  }

  const model = (process.env.METABENCH_HARNESS_MODEL ?? "").trim() || DEFAULT_MODEL;
  let proc;
  try {
    proc = await runCursorAgent(prompt, model);
  } catch (error) {
    await removeReservedPath("METABENCH_RUN");
    await removeReservedPath("METABENCH_SESSIONS_DIR");
    process.stderr.write(`metabench-cursor: could not launch cursor-agent: ${error.message ?? error}\n`);
    return 1;
  }

  if (proc.stderr) {
    process.stderr.write(proc.stderr);
  }
  // $METABENCH_RUN and $METABENCH_SESSIONS_DIR sit in the agent-writable
  // workspace: drop anything the agent planted there so only wrapper output survives.
  await removeReservedPath("METABENCH_RUN");
  await removeReservedPath("METABENCH_SESSIONS_DIR");

  const payload = parseResult(proc.stdout);
  if (payload && typeof payload.result === "string") {
    const text = payload.result;
    process.stdout.write(text.endsWith("\n") ? text : `${text}\n`);
  } else if (proc.stdout) {
    process.stdout.write(proc.stdout);
  }

  await writeUsage(payload, model);
  await writeSessionResponse(proc.stdout);
  return proc.code;
}

process.exitCode = await main();
