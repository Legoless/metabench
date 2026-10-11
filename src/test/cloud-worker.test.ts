import assert from "node:assert/strict";
import { test } from "node:test";
import type { CloudMachine } from "../cloud/provider.js";
import { createSshTransport } from "../cloud/worker.js";
import type { ExecOptions, ExecResult } from "../util/exec.js";

const machine: CloudMachine = { id: "1", name: "worker", host: "203.0.113.20", user: "root", identityFile: "/fixture/key" };
const success: ExecResult = { exitCode: 0, signal: null, stdout: "", stderr: "", timedOut: false, wallClockMs: 0 };

test("source sync allows one hour while excluding credentials and requested snapshot artifacts", async () => {
  const calls: { command: string; args: string[]; opts?: ExecOptions }[] = [];
  const transport = createSshTransport("/fixture/known_hosts", async (command, args, opts) => {
    calls.push({ command, args, opts });
    return success;
  });
  await transport.syncRepo(machine, "/frozen/bench source", "/var/metabench/bench", ["/data", "/.next", "/plans"]);
  assert.equal(calls.length, 1);
  const call = calls[0]!;
  assert.equal(call.command, "rsync");
  assert.equal(call.opts?.timeoutMs, 3_600_000, "Shared operator upload capacity must not terminate source preparation after twenty minutes");
  assert.deepEqual(call.args.slice(-2), ["/frozen/bench source/", "root@203.0.113.20:/var/metabench/bench/"]);
  const excludes = call.args.flatMap((arg, index, args) => args[index - 1] === "--exclude" ? [arg] : []);
  assert.deepEqual(excludes, [".git", "node_modules", "/dist", "/docs/dist", "/results", "/benchmarks/personal", "/.env*", "/data", "/.next", "/plans"]);
});

test("result fetch allows one hour for large compressed transcripts", async () => {
  let timeoutMs: number | undefined;
  const transport = createSshTransport("/fixture/known_hosts", async (_command, _args, opts) => {
    timeoutMs = opts?.timeoutMs;
    return success;
  });
  await transport.fetchDir(machine, "/var/metabench/results", "/local/results");
  assert.equal(timeoutMs, 3_600_000);
});

test("source sync rejects rsync failures and timeouts instead of accepting partial sources", async () => {
  for (const result of [{ ...success, exitCode: 23, stderr: "partial transfer" }, { ...success, timedOut: true }]) {
    const transport = createSshTransport("/fixture/known_hosts", async () => result);
    await assert.rejects(transport.syncRepo(machine, "/snapshot", "/var/metabench/app"),
      result.timedOut ? /rsync \/snapshot failed .*timedOut=true/ : /rsync \/snapshot failed .*exit 23.*partial transfer/);
  }
});
