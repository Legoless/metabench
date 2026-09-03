import { spawn } from "node:child_process";

export interface ExecOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  // Defaults to true. Security-sensitive subprocesses can opt into an exact,
  // caller-supplied environment instead of inheriting the Metabench process.
  inheritEnv?: boolean;
  timeoutMs?: number;
  stdoutLimit?: number;
  // When set, the string is written to the child's stdin and then closed
  // (e.g. piping a token into `codex login --with-api-key`).
  input?: string;
}

export interface ExecResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  wallClockMs: number;
}

export async function exec(
  command: string,
  args: string[],
  opts: ExecOptions = {},
): Promise<ExecResult> {
  return new Promise((resolvePromise) => {
    const start = process.hrtime.bigint();
    const child = spawn(command, args, {
      cwd: opts.cwd,
      env: opts.inheritEnv === false ? opts.env : { ...process.env, ...opts.env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    // stdin is opened but immediately closed (EOF) when no input is supplied —
    // equivalent to /dev/null for the non-stdin-reading commands exec runs.
    // A command that ignores stdin (or exits early, e.g. a login that rejects
    // the key immediately) closes the pipe before the write lands. Without a
    // listener Node escalates that EPIPE to an unhandled 'error' and the whole
    // run dies, instead of exec returning the child's real exit code + stderr.
    child.stdin.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "EPIPE" || err.code === "ERR_STREAM_DESTROYED") return;
      throw err;
    });
    if (opts.input !== undefined) child.stdin.write(opts.input);
    child.stdin.end();
    const stdoutLimit = opts.stdoutLimit ?? 4 * 1024 * 1024;
    let stdout = "";
    let stderr = "";
    let stdoutTruncated = false;
    let timedOut = false;

    child.stdout.on("data", (chunk: Buffer) => {
      if (stdout.length < stdoutLimit) {
        const remaining = stdoutLimit - stdout.length;
        stdout += chunk.length > remaining ? chunk.subarray(0, remaining).toString("utf8") : chunk.toString("utf8");
        if (stdout.length >= stdoutLimit && !stdoutTruncated) {
          stdoutTruncated = true;
          stdout += "\n... (stdout truncated) ...\n";
        }
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < stdoutLimit) {
        stderr += chunk.toString("utf8");
      }
    });

    let timer: NodeJS.Timeout | undefined;
    if (opts.timeoutMs && opts.timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
      }, opts.timeoutMs);
    }

    child.on("close", (exitCode, signal) => {
      if (timer) clearTimeout(timer);
      const wallClockMs = Number((process.hrtime.bigint() - start) / 1_000_000n);
      resolvePromise({ exitCode, signal, stdout, stderr, timedOut, wallClockMs });
    });
    child.on("error", (err) => {
      if (timer) clearTimeout(timer);
      const wallClockMs = Number((process.hrtime.bigint() - start) / 1_000_000n);
      resolvePromise({
        exitCode: null,
        signal: null,
        stdout,
        stderr: stderr + `\nspawn error: ${(err as Error).message}\n`,
        timedOut,
        wallClockMs,
      });
    });
  });
}
