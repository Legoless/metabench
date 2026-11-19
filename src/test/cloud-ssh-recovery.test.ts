import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { allowSshCidr, createSshCidrRefresher, type DigitalOceanAccount } from "../cloud/digitalocean.js";
import type { CloudMachine } from "../cloud/provider.js";
import { createSshTransport } from "../cloud/worker.js";
import type { ExecOptions, ExecResult } from "../util/exec.js";

const success: ExecResult = { exitCode: 0, signal: null, stdout: "", stderr: "", timedOut: false, wallClockMs: 1 };
const machine: CloudMachine = { id: "1", name: "worker", host: "203.0.113.20", user: "root", identityFile: "/fixture/key" };
const account: DigitalOceanAccount = {
  name: "digitalocean", context: "fixture", region: "fra1", image: "ubuntu", sshKey: "key", identityFile: "/fixture/key",
  sizes: { standard: "standard", heavy: "heavy" },
};

test("firewall refresh is idempotent and adds only the new public /32 without replacing existing access", async () => {
  const calls: string[][] = [];
  const rules = [{ protocol: "tcp", ports: "22", sources: { addresses: ["198.51.100.7/32"] } }];
  const run = async (_command: string, args: string[]): Promise<ExecResult> => {
    calls.push(args);
    return { ...success, stdout: JSON.stringify([{ id: "fw1", name: "metabench-mbfixture", inbound_rules: rules }]) };
  };
  await allowSshCidr(account, "mbfixture", "198.51.100.7/32", run);
  assert.equal(calls.length, 1);
  await allowSshCidr(account, "mbfixture", "203.0.113.8/32", run);
  assert.equal(calls.length, 3);
  assert.ok(calls[2]!.includes("protocol:tcp,ports:22,address:203.0.113.8/32"));
  assert.ok(calls.every((args) => !args.includes("remove-rules") && !args.includes("update")));
  for (const cidr of ["0.0.0.0/0", "203.0.113.8/24", "192.168.1.1/32"]) {
    await assert.rejects(allowSshCidr(account, "mbfixture", cidr, run), /public IPv4.*\/32/);
  }
  assert.equal(calls.length, 3, "Invalid CIDRs must fail before any provider API call");
});

test("concurrent IP recovery coalesces, throttles unchanged IPs, and supports a later second address change", async () => {
  let time = 0;
  let cidr = "198.51.100.7/32";
  let resolutions = 0;
  const authorized: string[] = [];
  const refresh = createSshCidrRefresher({
    initialCidr: "203.0.113.5/32", now: () => time,
    resolveCidr: async () => { resolutions += 1; return cidr; },
    allowCidr: async (value) => { authorized.push(value); },
  });
  assert.deepEqual(await Promise.all([refresh(), refresh(), refresh()]), [true, true, true]);
  assert.equal(resolutions, 1);
  assert.equal(await refresh(), false);
  time = 31_000;
  assert.equal(await refresh(), false);
  assert.equal(resolutions, 2);
  assert.deepEqual(authorized, ["198.51.100.7/32"]);
  time = 62_000;
  cidr = "203.0.113.8/32";
  assert.equal(await refresh(), true);
  assert.deepEqual(authorized, ["198.51.100.7/32", "203.0.113.8/32"]);
});

test("SSH connectivity retries after successful IP recovery without repeating remote command failures", async () => {
  let calls = 0;
  let refreshes = 0;
  const lost = { ...success, exitCode: 255, stderr: "ssh: connect to host 203.0.113.20 port 22: Connection timed out" };
  const transport = createSshTransport("/known_hosts", async () => ++calls === 1 ? lost : success, {
    recoverConnection: async () => { refreshes += 1; return true; },
  });
  assert.equal((await transport.exec(machine, "systemctl show metabench", 30_000)).exitCode, 0);
  assert.equal(calls, 2);
  assert.equal(refreshes, 1);
  for (const result of [
    { ...lost, stderr: "Permission denied (publickey)." },
    { ...lost, stderr: "Host key verification failed." },
    { ...lost, stderr: "WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!" },
    { ...lost, exitCode: 1, stderr: "remote command reports a broken pipe" },
    { ...success, exitCode: null, timedOut: true },
  ]) {
    let attempts = 0;
    const strict = createSshTransport("/known_hosts", async () => { attempts += 1; return result; }, {
      recoverConnection: async () => { throw new Error("must not refresh"); },
    });
    assert.deepEqual(await strict.exec(machine, "remote command", 30_000), result);
    assert.equal(attempts, 1);
  }
});

test("a failed IP lookup does not abandon an rsync that can be retried", async () => {
  let calls = 0;
  const stalled = { ...success, exitCode: 255, stderr: "Timeout, server 203.0.113.20 not responding.\n" };
  const transport = createSshTransport("/known_hosts", async () => ++calls === 1 ? stalled : success, {
    recoverConnection: async () => { throw new Error("The operation was aborted due to timeout"); },
    sleep: async () => {},
  });
  await transport.syncRepo(machine, "/repo", "/var/metabench/bench");
  assert.equal(calls, 2);
});

test("a timed-out env-file upload refreshes SSH access and retries", async () => {
  const calls: string[] = [];
  let refreshes = 0;
  const transport = createSshTransport("/known_hosts", async (command) => {
    calls.push(command);
    return command === "scp" && calls.filter((item) => item === "scp").length === 1
      ? { ...success, exitCode: null, signal: "SIGKILL", stderr: "", timedOut: true }
      : success;
  }, {
    recoverConnection: async () => { refreshes += 1; return true; },
    sleep: async () => { throw new Error("must not wait"); },
  });
  await transport.putFile(machine, "/secret.env", "/var/metabench/app/.env");
  assert.deepEqual(calls, ["scp", "scp", "ssh"]);
  assert.equal(refreshes, 1);
});

test("an rsync server timeout refreshes SSH access and retries the transfer once", async () => {
  let calls = 0;
  let refreshes = 0;
  const stalled = {
    ...success,
    exitCode: 255,
    stderr: "Timeout, server 203.0.113.20 not responding.\nrsync(41069): error: unexpected end of file\n",
  };
  const transport = createSshTransport("/known_hosts", async () => ++calls === 1 ? stalled : success, {
    recoverConnection: async () => { refreshes += 1; return true; },
    sleep: async () => { throw new Error("must not wait"); },
  });
  await transport.syncRepo(machine, "/repo", "/var/metabench/bench");
  assert.equal(calls, 2);
  assert.equal(refreshes, 1);
});

test("ambiguous SSH disconnects refresh access without replaying a possibly accepted worker launch", async () => {
  for (const stderr of ["client_loop: send disconnect: Connection reset", "kex_exchange_identification: Connection closed by remote host"]) {
    let calls = 0;
    let refreshes = 0;
    const disconnected = { ...success, exitCode: 255, stderr };
    const transport = createSshTransport("/known_hosts", async () => { calls += 1; return disconnected; }, {
      recoverConnection: async () => { refreshes += 1; return true; },
    });
    assert.deepEqual(await transport.exec(machine, "systemd-run --unit=metabench --collect bash -lc run", 30_000), disconnected);
    assert.equal(calls, 1, "The command might already have started or completed on the worker");
    assert.equal(refreshes, 1);
  }
  let calls = 0;
  const transport = createSshTransport("/known_hosts", async () => ++calls === 1
    ? { ...success, exitCode: 255, stderr: "ssh: connect to host 203.0.113.20 port 22: Connection timed out" }
    : success, { recoverConnection: async () => true });
  assert.equal((await transport.exec(machine, "systemd-run --unit=metabench --collect bash -lc run", 30_000)).exitCode, 0);
  assert.equal(calls, 2, "A failed TCP connect proves the command never reached the worker");
});

test("result transfer compresses and resumes, keeps SSH alive, and retries bounded transient failures", async () => {
  const calls: { args: string[]; opts?: ExecOptions }[] = [];
  const waits: number[] = [];
  const transport = createSshTransport("/known_hosts", async (command, args, opts) => {
    assert.equal(command, "rsync");
    calls.push({ args, opts });
    return calls.length === 1 ? { ...success, exitCode: null, timedOut: true }
      : calls.length === 2 ? { ...success, exitCode: 12, stderr: "rsync: connection unexpectedly closed" } : success;
  }, { sleep: async (ms) => { waits.push(ms); } });
  await transport.fetchDir(machine, "/var/metabench/results", "/local/results");
  assert.equal(calls.length, 3);
  assert.deepEqual(waits, [1_000, 2_000]);
  for (const call of calls) {
    assert.ok(call.args.includes("-az"));
    assert.ok(call.args.includes("--partial-dir=.metabench-rsync-partial"));
    assert.ok(call.args.includes("--timeout=120"));
    assert.equal(call.opts?.timeoutMs, 3_600_000);
    assert.match(call.args[call.args.indexOf("-e") + 1]!, /ServerAliveInterval=15.*ServerAliveCountMax=3/);
    assert.deepEqual(call.args.slice(-2), ["root@203.0.113.20:/var/metabench/results/", "/local/results/"]);
  }
  let exhausted = 0;
  const failing = createSshTransport("/known_hosts", async () => {
    exhausted += 1;
    return { ...success, exitCode: 30, stderr: "rsync: timeout in data send/receive" };
  }, { sleep: async () => {} });
  await assert.rejects(failing.fetchDir(machine, "/remote", "/local"), /exit 30/);
  assert.equal(exhausted, 3);
});

test("transfers do not retry authentication, host-key, protocol setup, or file permission failures", async () => {
  for (const result of [
    { ...success, exitCode: 255, stderr: "Permission denied (publickey)." },
    { ...success, exitCode: 12, stderr: "Host key verification failed." },
    { ...success, exitCode: 12, stderr: "protocol version mismatch -- is your shell clean?" },
    { ...success, exitCode: 12, stderr: "rsync: command not found" },
    { ...success, exitCode: 23, stderr: "rsync: read failed: Permission denied (13)" },
  ]) {
    let calls = 0;
    const transport = createSshTransport("/known_hosts", async () => { calls += 1; return result; }, {
      sleep: async () => { throw new Error("must not retry"); },
      recoverConnection: async () => { throw new Error("must not refresh"); },
    });
    await assert.rejects(transport.fetchDir(machine, "/remote", "/local"), /rsync \/remote failed/);
    assert.equal(calls, 1);
  }
});

test("fetch defaults to current-IP authorization before SSH, supports opt-out, and leaves empty fleets alone", { timeout: 25_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-fetch-access-"));
  const bin = join(root, "bin");
  const callsFile = join(root, "calls.jsonl");
  const key = join(root, "identity");
  const cli = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "bin", "metabench.js");
  try {
    await mkdir(bin);
    await writeFile(key, "fixture", { mode: 0o600 });
    const fixture = `#!/usr/bin/env node
const { appendFileSync } = require("node:fs");
const { basename } = require("node:path");
const command = basename(process.argv[1]), args = process.argv.slice(2);
appendFileSync(${JSON.stringify(callsFile)}, JSON.stringify({ command, args }) + "\\n");
if (command === "doctl" && args.includes("droplet") && args.includes("list")) console.log(process.env.TEST_DROPLETS);
else if (command === "doctl" && args.includes("firewall") && args.includes("list")) console.log(JSON.stringify([{ id: "fw1", name: "metabench-mbfixture", inbound_rules: [] }]));
else if (command === "ssh" && args.at(-1).startsWith("systemctl")) console.log("LoadState=loaded\\nActiveState=inactive\\nResult=success\\nExecMainStatus=0\\n");
`;
    for (const command of ["doctl", "ssh", "rsync"]) {
      await writeFile(join(bin, command), fixture);
      await chmod(join(bin, command), 0o755);
    }
    const baseEnv: NodeJS.ProcessEnv = { ...process.env };
    for (const name of Object.keys(baseEnv)) if (name.startsWith("METABENCH_") || name.startsWith("DIGITALOCEAN_")) delete baseEnv[name];
    Object.assign(baseEnv, {
      METABENCH_HOME: root, DIGITALOCEAN_CONTEXT: "fixture", METABENCH_CLOUD_SSH_KEY: "fixture",
      METABENCH_SSH_IDENTITY: key, METABENCH_CLOUD_SSH_CIDR: "198.51.100.7/32", PATH: `${bin}:${process.env.PATH ?? ""}`,
    });
    const droplet = { id: 1, name: "mbfixture-examples-sha256-node", networks: { v4: [{ ip_address: machine.host, type: "public" }] } };
    for (const scenario of [
      { flags: [], machines: [droplet], authorize: true },
      { flags: ["--allow-my-ip"], machines: [droplet], authorize: true },
      { flags: ["--no-allow-my-ip"], machines: [droplet], authorize: false },
      { flags: [], machines: [], authorize: false },
    ]) {
      await writeFile(callsFile, "");
      const result = await promisify(execFile)(process.execPath, [cli, "--json", "cloud", "fetch", "mbfixture", "--results-dir", join(root, "results"), ...scenario.flags], {
        cwd: root, env: { ...baseEnv, TEST_DROPLETS: JSON.stringify(scenario.machines) }, timeout: 15_000,
      });
      assert.equal(JSON.parse(result.stdout).ok, true, result.stderr);
      const calls = (await readFile(callsFile, "utf8")).trim().split("\n").map((line) => JSON.parse(line)) as { command: string; args: string[] }[];
      const add = calls.findIndex((call) => call.command === "doctl" && call.args.includes("add-rules"));
      assert.equal(add >= 0, scenario.authorize);
      assert.equal(calls[0]!.command, "doctl");
      assert.ok(calls[0]!.args.includes("droplet") && calls[0]!.args.includes("list"));
      if (scenario.authorize) assert.ok(add < calls.findIndex((call) => call.command === "ssh"));
      if (scenario.machines.length === 0) assert.equal(calls.length, 1, "An empty fleet must not detect IPs or require an existing firewall");
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
