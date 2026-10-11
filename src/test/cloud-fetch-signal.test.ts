import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const cliPath = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "bin", "metabench.js");

async function waitFor(check: () => Promise<boolean> | boolean, message: string, timeout = 5_000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((done) => setTimeout(done, 20));
  }
  assert.fail(message);
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  test(`forced cloud fetch ${signal} stops detached transfers and retains cloud workers`, { timeout: 25_000 }, async () => {
    const root = await mkdtemp(join(tmpdir(), "metabench-fetch-signal-"));
    const bin = join(root, "bin");
    const callsFile = join(root, "calls.jsonl");
    const transferPidFile = join(root, "transfer.pid");
    const key = join(root, "identity");
    let child: ReturnType<typeof spawn> | undefined;
    let transferPid: number | undefined;
    let exit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
    let spawnError: Error | undefined;
    let stderr = "";
    try {
      await mkdir(bin);
      await writeFile(key, "fixture", { mode: 0o600 });
      const fixture = `#!/usr/bin/env node
const { appendFileSync, writeFileSync } = require("node:fs");
const { basename } = require("node:path");
const command = basename(process.argv[1]), args = process.argv.slice(2);
appendFileSync(${JSON.stringify(callsFile)}, JSON.stringify({ command, args, pid: process.pid }) + "\\n");
if (command === "doctl" && args.includes("droplet") && args.includes("list")) {
  console.log(JSON.stringify([{ id: 1, name: "mbfixture-examples-one", networks: { v4: [{ ip_address: "203.0.113.20", type: "public" }] } }]));
} else if (command === "ssh" && args.at(-1).startsWith("systemctl")) {
  console.log("LoadState=loaded\\nActiveState=inactive\\nResult=success\\nExecMainStatus=0\\n");
} else if (command === "rsync") {
  writeFileSync(${JSON.stringify(transferPidFile)}, String(process.pid));
  setInterval(() => {}, 1000);
}
`;
      for (const command of ["doctl", "ssh", "rsync"]) {
        await writeFile(join(bin, command), fixture);
        await chmod(join(bin, command), 0o755);
      }
      const env: NodeJS.ProcessEnv = { ...process.env };
      for (const name of Object.keys(env)) if (name.startsWith("METABENCH_") || name.startsWith("DIGITALOCEAN_")) delete env[name];
      Object.assign(env, {
        METABENCH_HOME: root, DIGITALOCEAN_CONTEXT: "signal-fixture", METABENCH_CLOUD_SSH_KEY: "fixture",
        METABENCH_SSH_IDENTITY: key, PATH: `${bin}:${process.env.PATH ?? ""}`,
      });
      child = spawn(process.execPath, [cliPath, "cloud", "fetch", "mbfixture", "--no-allow-my-ip",
        "--destroy", "--results-dir", join(root, "results")], { cwd: root, env });
      child.stdout!.on("data", () => {});
      child.stderr!.on("data", (data: Buffer) => { stderr += data.toString(); });
      child.once("error", (error) => { spawnError = error; });
      child.once("close", (code, exitSignal) => { exit = { code, signal: exitSignal }; });

      await waitFor(async () => {
        if (spawnError) throw spawnError;
        assert.equal(exit, undefined, stderr);
        try {
          transferPid = Number(await readFile(transferPidFile, "utf8"));
          return Number.isInteger(transferPid) && transferPid > 0;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
          throw error;
        }
      }, "The fake result transfer did not start", 7_000);
      assert.equal(child.kill(signal), true);
      await waitFor(() => stderr.includes("interrupt — stopping the wait; VMs are left running"), "The first interrupt was not handled");
      assert.equal(exit, undefined, "The first interrupt must allow an in-flight transfer to finish gracefully");
      assert.equal(processAlive(transferPid!), true);

      assert.equal(child.kill(signal), true);
      await waitFor(() => exit !== undefined, "Forced fetch cancellation did not exit");
      assert.deepEqual(exit, { code: 130, signal: null }, stderr);
      await waitFor(() => !processAlive(transferPid!), "Forced cancellation left the detached transfer running");
      const calls = (await readFile(callsFile, "utf8")).trim().split("\n")
        .map((line) => JSON.parse(line)) as { command: string; args: string[] }[];
      assert.equal(calls.filter((call) => call.command === "rsync").length, 1);
      assert.equal(calls.some((call) => call.command === "doctl" && call.args.includes("delete")), false,
        "Incomplete transfers must retain their remote workers");
    } finally {
      // The assertion must never leave the fake detached transfer behind.
      if (transferPid === undefined) {
        try { transferPid = Number(await readFile(transferPidFile, "utf8")); } catch { /* The transfer never started. */ }
      }
      if (transferPid !== undefined && Number.isInteger(transferPid) && transferPid > 0) {
        try { process.kill(-transferPid, "SIGKILL"); } catch { /* Already reaped. */ }
      }
      if (child && child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
        await waitFor(() => child!.exitCode !== null || child!.signalCode !== null, "Test CLI did not terminate during cleanup");
      }
      await rm(root, { recursive: true, force: true });
    }
  });
}
