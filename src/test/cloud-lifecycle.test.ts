import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { CloudMachine, CloudProvider } from "../cloud/provider.js";
import { reattachFleet, runFleet, type FleetJournal, type RunFleetOptions } from "../cloud/run.js";
import { REMOTE_EXIT_CODE_FILE, type FleetTransport } from "../cloud/worker.js";
import type { ExecResult } from "../util/exec.js";

const success = (stdout = ""): ExecResult => ({
  exitCode: 0, signal: null, stdout, stderr: "", timedOut: false, wallClockMs: 0,
});
const completed = "LoadState=loaded\nActiveState=inactive\nResult=success\nExecMainStatus=0\n";
const running = "LoadState=loaded\nActiveState=active\nResult=\nExecMainStatus=\n";
const failed = "LoadState=loaded\nActiveState=failed\nResult=exit-code\nExecMainStatus=1\n";

async function fixture(body: (value: {
  root: string;
  options: RunFleetOptions;
  provider: CloudProvider;
  transport: FleetTransport;
  machines: CloudMachine[];
  destroyed: () => number;
}) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "metabench-cloud-lifecycle-"));
  const machines: CloudMachine[] = [];
  let deletes = 0;
  const provider: CloudProvider = {
    name: "digitalocean",
    async open() {},
    async create(input) {
      const machine = { id: String(machines.length + 1), name: `mbrecover-${input.benchmark.replaceAll("/", "-")}`,
        host: "203.0.113.10", user: "root", identityFile: "/fixture/key" };
      machines.push(machine);
      return machine;
    },
    async list() { return machines; },
    async destroyRun() { deletes += 1; },
  };
  const transport: FleetTransport = {
    async exec(_machine, command) { return success(command.startsWith("systemctl") ? completed : ""); },
    async syncRepo() {}, async putFile() {}, async fetchDir() {},
  };
  const options: RunFleetOptions = {
    runId: "mbrecover", provider, transport, repeats: 1, repoDir: root, resultsDir: root,
    shards: [{ benchmark: "examples/one", class: "standard", harnesses: ["codex"], agentTimeoutMs: 1_000, judgeTimeoutMs: 1_000 }],
    sshCidr: "203.0.113.5/32", sizeOf: () => "standard", sleep: async () => {}, pollMs: 0,
  };
  try {
    await body({ root, options, provider, transport, machines, destroyed: () => deletes });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("ordinary fetch failure retains finished workers and records that their files are not collected", async () => {
  await fixture(async ({ options, transport, destroyed, root }) => {
    let attempts = 0;
    transport.fetchDir = async () => { attempts += 1; throw new Error("incomplete transcript transfer"); };
    const result = await runFleet(options);
    assert.equal(attempts, 2);
    assert.equal(result.outcomes[0]?.fetched, false);
    assert.equal(result.outcomes[0]?.ok, false);
    assert.equal(destroyed(), 0);
    const journal = JSON.parse(await readFile(join(root, "fleet.json"), "utf8")) as FleetJournal;
    assert.equal(journal.machines[0]?.launch_attempted, true);
  });
});

test("a successful second fetch completes collection and permits cleanup", async () => {
  await fixture(async ({ options, transport, destroyed }) => {
    let attempts = 0;
    transport.fetchDir = async () => { if (++attempts === 1) throw new Error("transient rsync failure"); };
    const result = await runFleet(options);
    assert.equal(attempts, 2);
    assert.deepEqual([result.outcomes[0]?.ok, result.outcomes[0]?.fetched], [true, true]);
    assert.equal(result.outcomes[0]?.error, undefined);
    assert.equal(destroyed(), 1);
  });
});

test("a wait deadline retains a still-running measurement rather than fetching a partial snapshot and deleting it", async () => {
  await fixture(async ({ options, transport, destroyed }) => {
    let milliseconds = Date.UTC(2026, 9, 11);
    let fetches = 0;
    options.now = () => new Date(milliseconds);
    options.sleep = async () => { milliseconds += 46 * 60_000; };
    transport.exec = async (_machine, command) => success(command.startsWith("systemctl") ? running : "");
    transport.fetchDir = async () => { fetches += 1; };
    const result = await runFleet(options);
    assert.match(result.outcomes[0]?.error ?? "", /timed out waiting/);
    assert.equal(result.outcomes[0]?.fetched, false);
    assert.equal(fetches, 0);
    assert.equal(destroyed(), 0);
  });
});

test("an SSH failure after accepting systemd start retains the ambiguous worker and its recovery journal", async () => {
  await fixture(async ({ options, transport, root, destroyed }) => {
    transport.exec = async (_machine, command) => {
      if (command.startsWith("systemd-run")) {
        const journal = JSON.parse(await readFile(join(root, "fleet.json"), "utf8")) as FleetJournal;
        assert.equal(journal.machines[0]?.launch_attempted, true, "Recovery state must be durable before start can reach the VM");
        return { ...success(), exitCode: 255, stderr: "SSH connection lost after start" };
      }
      return success(command.startsWith("systemctl") ? running : "");
    };
    const result = await runFleet(options);
    assert.match(result.outcomes[0]?.error ?? "", /failed to start/);
    assert.equal(result.outcomes[0]?.fetched, false);
    assert.equal(destroyed(), 0);
  });
});

test("an ambiguous start that subsequently reports a completed failed unit is fully collected and cleaned up", async () => {
  await fixture(async ({ options, transport, destroyed }) => {
    transport.exec = async (_machine, command) => {
      if (command.startsWith("systemd-run")) return { ...success(), exitCode: 255, stderr: "SSH connection lost" };
      return success(command.startsWith("systemctl") ? failed : "");
    };
    const result = await runFleet(options);
    assert.equal(result.outcomes[0]?.ok, false);
    assert.equal(result.outcomes[0]?.fetched, true);
    assert.equal(destroyed(), 1);
  });
});

test("prelaunch preparation failures are safe to clean up", async () => {
  await fixture(async ({ options, transport, root, destroyed }) => {
    transport.syncRepo = async () => { throw new Error("source upload failed"); };
    const result = await runFleet(options);
    assert.match(result.outcomes[0]?.error ?? "", /source upload failed/);
    assert.equal(destroyed(), 1);
    const journal = JSON.parse(await readFile(join(root, "fleet.json"), "utf8")) as FleetJournal;
    assert.equal(journal.machines[0]?.launch_attempted, false);
  });
});

test("a failed system log transfer also retains the remote artifacts", async () => {
  await fixture(async ({ options, transport, destroyed }) => {
    transport.exec = async (_machine, command) => command.startsWith("journalctl")
      ? { ...success(), exitCode: 255, stderr: "lost SSH connection" }
      : success(command.startsWith("systemctl") ? completed : "");
    const result = await runFleet(options);
    assert.equal(result.outcomes[0]?.fetched, false);
    assert.match(result.outcomes[0]?.error ?? "", /runner log fetch failed/);
    assert.equal(destroyed(), 0);
  });
});

test("reattach settles every shard and writes an audit when another shard cannot be fetched", async () => {
  await fixture(async ({ root, provider, transport, destroyed }) => {
    await provider.create({ runId: "mbrecover", benchmark: "examples/one", class: "standard" });
    await provider.create({ runId: "mbrecover", benchmark: "examples/two", class: "standard" });
    let finishSlow: (() => void) | undefined;
    const pending = new Promise<void>((resolve) => { finishSlow = resolve; });
    let startedSlow: (() => void) | undefined;
    const started = new Promise<void>((resolve) => { startedSlow = resolve; });
    transport.fetchDir = async (machine) => {
      if (machine.id === "1") throw new Error("partial transfer");
      startedSlow!();
      await pending;
    };
    const recovery = reattachFleet({ runId: "mbrecover", provider, transport, resultsDir: root, destroy: true });
    await started;
    let settled = false;
    void recovery.then(() => { settled = true; });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(settled, false);
    assert.equal(destroyed(), 0);
    finishSlow!();
    const result = await recovery;
    assert.deepEqual(result.outcomes.map((outcome) => outcome.state), ["unknown", "fetched"]);
    assert.match(result.outcomes[0]?.detail ?? "", /partial transfer/);
    assert.equal(result.destroyed, false);
    const audit = JSON.parse(await readFile(join(root, "fleet-fetch.json"), "utf8")) as { outcomes: unknown[]; destroyed: boolean };
    assert.equal(audit.outcomes.length, 2);
    assert.equal(audit.destroyed, false);
  });
});

test("recovery cleans up never-launched workers only after their journaled coordinator is confirmed dead", async () => {
  const exited = spawnSync(process.execPath, ["-e", "console.log(process.pid)"], { encoding: "utf8" });
  assert.equal(exited.status, 0);
  const deadPid = Number(exited.stdout.trim());
  for (const scenario of ["stopped", "alive", "legacy"] as const) {
    await fixture(async ({ root, provider, transport, machines, destroyed }) => {
      await provider.create({ runId: "mbrecover", benchmark: "examples/one", class: "standard" });
      await writeFile(join(root, "fleet.json"), JSON.stringify({ schema: "metabench/fleet/v1", run_id: "mbrecover",
        ...(scenario !== "legacy" ? { coordinator_host: hostname(), coordinator_pid: scenario === "alive" ? process.pid : deadPid } : {}),
        machines: [{ ...machines[0], benchmark: "examples/one", ...(scenario !== "legacy" ? { launch_attempted: false } : {}) }] }));
      let probes = 0;
      transport.exec = async (_machine, command) => {
        probes += 1;
        if (command.includes(REMOTE_EXIT_CODE_FILE)) return success();
        return success("LoadState=not-found\nActiveState=\nResult=\nExecMainStatus=\n");
      };
      const result = await reattachFleet({ runId: "mbrecover", provider, transport, resultsDir: root, destroy: true });
      assert.equal(result.outcomes[0]?.state, scenario === "stopped" ? "not_started" : "unknown");
      assert.equal(result.destroyed, scenario === "stopped");
      assert.equal(destroyed(), scenario === "stopped" ? 1 : 0);
      assert.equal(probes, scenario === "stopped" ? 0 : 2);
    });
  }
});

test("recovery permits cleanup of a failed unit after all of its artifacts have been fetched", async () => {
  await fixture(async ({ root, provider, transport, destroyed }) => {
    await provider.create({ runId: "mbrecover", benchmark: "examples/one", class: "standard" });
    transport.exec = async (_machine, command) => success(command.startsWith("systemctl") ? failed : "");
    const result = await reattachFleet({ runId: "mbrecover", provider, transport, resultsDir: root, destroy: true });
    assert.equal(result.outcomes[0]?.state, "fetched");
    assert.equal(result.outcomes[0]?.ok, false);
    assert.equal(result.destroyed, true);
    assert.equal(destroyed(), 1);
  });
});

test("a failed completion-marker probe cannot authorize collection and destruction from partial stdout", async () => {
  await fixture(async ({ root, provider, transport, destroyed }) => {
    await provider.create({ runId: "mbrecover", benchmark: "examples/one", class: "standard" });
    transport.exec = async (_machine, command) => command.includes(REMOTE_EXIT_CODE_FILE)
      ? { ...success("0\n"), exitCode: 255, stderr: "completion probe disconnected" }
      : success("LoadState=not-found\nActiveState=\nResult=\nExecMainStatus=\n");
    transport.fetchDir = async () => { assert.fail("A partial marker cannot mean finished"); };
    const result = await reattachFleet({ runId: "mbrecover", provider, transport, resultsDir: root, destroy: true });
    assert.equal(result.outcomes[0]?.state, "unknown");
    assert.match(result.outcomes[0]?.detail ?? "", /completion probe disconnected/);
    assert.equal(result.destroyed, false);
    assert.equal(destroyed(), 0);
  });
});
