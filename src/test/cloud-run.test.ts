import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ExecResult } from "../util/exec.js";
import {
  allowSshCidr,
  createDigitalOceanProvider,
  dropletCreateArgs,
  firewallCreateArgs,
  firewallName,
  parseDroplets,
  runTag,
  type DigitalOceanAccount,
} from "../cloud/digitalocean.js";
import type { CloudProvider, CloudMachine } from "../cloud/provider.js";
import { CloudRunAborted, reattachFleet, runFleet } from "../cloud/run.js";
import { gradeDeferredResults } from "../runner/orchestrator.js";
import type { CloudShard } from "../cloud/plan.js";
import { createSshTransport, remoteWorkerCommand, REMOTE_EXIT_CODE_FILE, type FleetTransport } from "../cloud/worker.js";

test("repo sync never copies root .env files, including per-provider .env.<name> files", async () => {
  const calls: string[][] = [];
  const transport = createSshTransport("/tmp/known_hosts", async (_command, args): Promise<ExecResult> => {
    calls.push(args);
    return { exitCode: 0, signal: null, stdout: "", stderr: "", timedOut: false, wallClockMs: 0 };
  });
  const machine: CloudMachine = { id: "1", name: "m", host: "203.0.113.5", user: "root", identityFile: "/tmp/id" };
  await transport.syncRepo(machine, "/repo", "/var/metabench/bench");
  const excludes = calls[0]!.flatMap((arg, i, all) => (all[i - 1] === "--exclude" ? [arg] : []));
  assert.ok(excludes.includes("/.env*"), `excludes: ${excludes.join(" ")}`);
});

const profile: DigitalOceanAccount = {
  name: "digitalocean",
  context: "blubblub-sandbox",
  region: "nyc3",
  image: "ubuntu-24-04-x64",
  sshKey: "aa:bb:cc",
  identityFile: "/tmp/metabench-test-key",
  project: "metabench",
  sizes: { standard: "s-2vcpu-4gb", heavy: "s-4vcpu-8gb" },
};

function ok(stdout = ""): ExecResult {
  return { exitCode: 0, signal: null, stdout, stderr: "", timedOut: false, wallClockMs: 1 };
}

function fail(stderr: string): ExecResult {
  return { exitCode: 1, signal: null, stdout: "", stderr, timedOut: false, wallClockMs: 1 };
}

const shard = (benchmark: string, harnesses: string[], machineClass: CloudShard["class"]): CloudShard => ({
  benchmark,
  class: machineClass,
  harnesses,
  agentTimeoutMs: 1_000,
  judgeTimeoutMs: 1_000,
});

test("droplet and firewall arguments pin the run tag, size, and ssh cidr", () => {
  const create = dropletCreateArgs({
    profile,
    runId: "mbtest",
    benchmark: "mining/randomx",
    class: "heavy",
    userDataFile: "/tmp/cloud-init.yaml",
    projectId: "project-1",
  });
  assert.equal(create[3], "mbtest-mining-randomx");
  assert.ok(create.includes("s-4vcpu-8gb"));
  assert.ok(create.includes(`metabench,${runTag("mbtest")}`));
  assert.ok(create.includes("--project-id"));
  assert.ok(create.includes("project-1"));
  const firewall = firewallCreateArgs("mbtest", "203.0.113.5/32");
  assert.ok(firewall.includes(firewallName("mbtest")));
  assert.ok(firewall.includes(runTag("mbtest")));
  assert.ok(firewall.includes("protocol:tcp,ports:22,address:203.0.113.5/32"));
  assert.deepEqual(parseDroplets(JSON.stringify([{
    id: 42,
    name: "mbtest-mining-randomx",
    networks: { v4: [{ ip_address: "10.0.0.5", type: "private" }, { ip_address: "203.0.113.10", type: "public" }] },
  }])), [{ id: "42", name: "mbtest-mining-randomx", publicIpv4: "203.0.113.10" }]);
});

test("provider open, create, and destroy talk to doctl and then remove the run", async () => {
  const calls: string[][] = [];
  let userData = "";
  const run = async (_command: string, args: string[]): Promise<ExecResult> => {
    calls.push(args);
    const text = args.join(" ");
    if (text.includes("droplet create")) {
      userData = await readFile(args[args.indexOf("--user-data-file") + 1]!, "utf8");
      return ok(JSON.stringify([{
        id: 7,
        name: "mbtest-examples-sha256-node",
        networks: { v4: [{ ip_address: "203.0.113.10", type: "public" }] },
      }]));
    }
    if (text.includes("projects list")) return ok(JSON.stringify([{ id: "proj-1", name: "metabench" }]));
    if (text.includes("firewall list")) return ok(JSON.stringify([{ id: "fw-1", name: firewallName("mbtest") }]));
    if (text.includes("droplet delete")) return fail("No Droplets found");
    if (text.includes("firewall delete")) return fail("404 Firewall not found");
    if (text.includes("tag delete")) return fail("404 tag not found");
    return ok(text.includes("firewall create") ? JSON.stringify([{ id: "fw-1", name: firewallName("mbtest") }]) : "");
  };
  const provider = createDigitalOceanProvider(profile, run);
  await provider.open({ runId: "mbtest", sshCidr: "203.0.113.5/32" });
  const machine = await provider.create({ runId: "mbtest", benchmark: "examples/sha256-node", class: "standard" });
  assert.equal(machine.host, "203.0.113.10");
  assert.equal(machine.user, "root");
  assert.match(userData, /docker\.io/);
  assert.doesNotMatch(userData, /203\.0\.113\.5|aa:bb:cc|API_KEY/);
  assert.ok(calls.every((args) => args.includes("--context") && args.includes("blubblub-sandbox")));
  await provider.destroyRun("mbtest");
  const flat = calls.map((args) => args.join(" "));
  assert.ok(flat.some((line) => line.includes("droplet delete") && line.includes(runTag("mbtest"))));
  assert.ok(flat.some((line) => line.includes("firewall delete") && line.includes("fw-1")));
  assert.ok(flat.some((line) => line.includes("tag delete") && line.includes(runTag("mbtest"))));
});

test("fleet copies the repo and env, runs the shard, fetches results, and destroys the run", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-fleet-"));
  const events: string[] = [];
  const commands: string[] = [];
  try {
    const envFile = join(root, ".env");
    await writeFile(envFile, "OPENAI_API_KEY=test\n", { mode: 0o600 });
    const provider: CloudProvider = {
      name: "digitalocean",
      async open() { events.push("open"); },
      async create(input) {
        events.push(`create:${input.benchmark}`);
        const machine: CloudMachine = {
          id: input.benchmark,
          name: input.benchmark,
          host: "203.0.113.10",
          user: "root",
          identityFile: "/key",
        };
        return machine;
      },
      async destroyRun() { events.push("destroy"); },
      async list() { return []; },
    };
    const transport: FleetTransport = {
      async exec(_machine, command) {
        commands.push(command);
        if (command.startsWith("systemctl")) {
          return ok("LoadState=loaded\nActiveState=inactive\nResult=success\nExecMainStatus=0\n");
        }
        if (command.startsWith("journalctl")) return ok("runner log\n");
        return ok("");
      },
      async syncRepo() { events.push("sync"); },
      async putFile(_machine, local) { events.push(`put:${local}`); },
      async fetchDir() { events.push("fetch"); },
    };
    const resultsDir = join(root, "results");
    const fleet = await runFleet({
      runId: "mbtest",
      provider,
      shards: [
        shard("examples/sha256-node", ["codex", "grok"], "standard"),
        shard("mining/randomx", ["grok", "codex"], "heavy"),
      ],
      repeats: 1,
      repoDir: root,
      envFile,
      resultsDir,
      sshCidr: "203.0.113.5/32",
      sizeOf: (item) => profile.sizes[item.class],
      transport,
      sleep: async () => {},
      pollMs: 0,
      preserveOnStop: () => true,
    });
    assert.deepEqual(fleet.outcomes.map((outcome) => outcome.ok), [true, true]);
    assert.ok(events.includes("destroy"));
    assert.ok(events.includes(`put:${envFile}`));
    assert.ok(commands.some((command) => command.includes("examples/sha256-node") && command.includes("--cleanup full")));
    assert.equal(commands.some((command) => command.includes("--skip-judge")), false);
    assert.ok(commands.some((command) => command.includes("mining/randomx") && command.includes("--harness '\\''grok'\\''")));
    const journal = JSON.parse(await readFile(join(resultsDir, "fleet.json"), "utf8")) as { machines: Array<{ benchmark: string; size: string }> };
    assert.equal(journal.machines.find((machine) => machine.benchmark === "mining/randomx")?.size, "s-4vcpu-8gb");
    assert.equal(await readFile(join(resultsDir, "examples/sha256-node", "runner.log"), "utf8"), "runner log\n");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a local judge skips grading on the VM and does not need Docker for an empty fetch", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-fleet-local-"));
  const commands: string[] = [];
  let destroyed = false;
  const saved = { host: process.env.DOCKER_HOST, context: process.env.DOCKER_CONTEXT };
  process.env.DOCKER_HOST = "unix:///nonexistent/metabench-local-judge.sock";
  delete process.env.DOCKER_CONTEXT;
  try {
    const fleet = await runFleet({
      runId: "mblocal",
      provider: {
        name: "digitalocean",
        async open() {},
        async create() {
          return { id: "1", name: "one", host: "203.0.113.10", user: "root", identityFile: "/key" };
        },
        async destroyRun() { destroyed = true; },
        async list() { return []; },
      },
      shards: [shard("examples/sha256-node", ["codex"], "standard")],
      repeats: 1,
      repoDir: root,
      resultsDir: join(root, "results"),
      sshCidr: "203.0.113.5/32",
      sizeOf: () => "s-2vcpu-4gb",
      judge: "local",
      transport: {
        async exec(_machine, command) {
          commands.push(command);
          if (command.startsWith("systemctl")) {
            return ok("LoadState=loaded\nActiveState=inactive\nResult=success\nExecMainStatus=0\n");
          }
          return ok("");
        },
        async syncRepo() {},
        async putFile() {},
        async fetchDir() {},
      },
      sleep: async () => {},
      pollMs: 0,
    });
    assert.equal(fleet.outcomes[0]?.ok, true);
    assert.equal(destroyed, true);
    assert.ok(commands.some((command) => command.includes("--skip-judge")));
    assert.deepEqual(await gradeDeferredResults(join(root, "results")), []);
  } finally {
    if (saved.host === undefined) delete process.env.DOCKER_HOST;
    else process.env.DOCKER_HOST = saved.host;
    if (saved.context === undefined) delete process.env.DOCKER_CONTEXT;
    else process.env.DOCKER_CONTEXT = saved.context;
    await rm(root, { recursive: true, force: true });
  }
});

test("a failed unit still destroys the run", async () => {
  let destroyed = false;
  const fleet = await runFleet({
    runId: "mbfail",
    provider: {
      name: "digitalocean",
      async open() {},
      async create() {
        return { id: "1", name: "one", host: "203.0.113.10", user: "root", identityFile: "/key" };
      },
      async destroyRun() { destroyed = true; },
      async list() { return []; },
    },
    shards: [shard("examples/sha256-node", ["codex"], "standard")],
    repeats: 1,
    repoDir: "/repo",
    resultsDir: await mkdtemp(join(tmpdir(), "metabench-fleet-fail-")),
    sshCidr: "203.0.113.5/32",
    sizeOf: () => "s-2vcpu-4gb",
    transport: {
      async exec(_machine, command) {
        if (command.startsWith("systemctl")) {
          return ok("LoadState=loaded\nActiveState=failed\nResult=exit-code\nExecMainStatus=1\n");
        }
        return ok("");
      },
      async syncRepo() {},
      async putFile() {},
      async fetchDir() {},
    },
    sleep: async () => {},
    pollMs: 0,
  });
  assert.equal(fleet.outcomes[0]?.ok, false);
  assert.equal(destroyed, true);
});

test("abort deletes machines that were already created", async () => {
  let destroyed = false;
  await assert.rejects(
    runFleet({
      runId: "mbabort",
      provider: {
        name: "digitalocean",
        async open() {},
        async create() {
          return { id: "1", name: "one", host: "203.0.113.10", user: "root", identityFile: "/key" };
        },
        async destroyRun() { destroyed = true; },
        async list() { return []; },
      },
      shards: [shard("examples/sha256-node", ["codex"], "standard")],
      repeats: 1,
      repoDir: "/repo",
      resultsDir: await mkdtemp(join(tmpdir(), "metabench-fleet-abort-")),
      sshCidr: "203.0.113.5/32",
      sizeOf: () => "s-2vcpu-4gb",
      shouldStop: () => true,
      transport: {
        async exec() { return ok(""); },
        async syncRepo() {},
        async putFile() {},
        async fetchDir() {},
      },
      sleep: async () => {},
    }),
    CloudRunAborted,
  );
  assert.equal(destroyed, true);
});

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  test(`${signal} after worker launch ${signal === "SIGTERM" ? "preserves" : "destroys"} the remote fleet`, async () => {
    const root = await mkdtemp(join(tmpdir(), "metabench-fleet-signal-"));
    let stopped = false;
    let destroyed = false;
    let fetched = false;
    try {
      await assert.rejects(runFleet({
        runId: "mbsignal",
        provider: {
          name: "digitalocean",
          async open() {},
          async create() { return { id: "1", name: "one", host: "203.0.113.10", user: "root", identityFile: "/key" }; },
          async destroyRun() { destroyed = true; },
          async list() { return []; },
        },
        shards: [shard("examples/sha256-node", ["codex"], "standard")],
        repeats: 1, repoDir: root, resultsDir: root, sshCidr: "203.0.113.5/32", sizeOf: () => "s-2vcpu-4gb",
        shouldStop: () => stopped,
        preserveOnStop: () => signal === "SIGTERM",
        transport: {
          async exec(_machine, command) {
            if (command.startsWith("systemd-run")) {
              // The unit was accepted remotely, then the coordinator's SSH client was killed.
              stopped = true;
              return fail("local SSH client terminated");
            }
            return ok();
          },
          async syncRepo() {}, async putFile() {},
          async fetchDir() { fetched = true; },
        },
        sleep: async () => {},
      }), CloudRunAborted);
      assert.equal(destroyed, signal === "SIGINT");
      assert.equal(fetched, false, "Signal handling must not start another SSH transfer after local clients were stopped");
      const journal = JSON.parse(await readFile(join(root, "fleet.json"), "utf8")) as { machines: { id: string }[] };
      assert.deepEqual(journal.machines.map((machine) => machine.id), ["1"], "Detached workers retain their recovery journal");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
}

test("worker command records the exit code and honors benchDir and setupCmd", () => {
  const command = remoteWorkerCommand({
    benchmark: "lego-pdf/76917-nissan-skyline-gt-r-r34",
    harnesses: ["claude-code"],
    repeats: 1,
    model: "claude-opus-5-5",
    benchDir: "/var/metabench/bench",
    setupCmd: "sh /var/metabench/bench/base/build.sh",
  });
  // Discovery comes from the bench repo's cwd (benchmarks/ + .metabench/), not
  // METABENCH_HOME, which would never read the repo's .metabench/harnesses/.
  assert.ok(!command.includes("METABENCH_HOME"));
  assert.ok(command.includes("cd '\\''/var/metabench/bench'\\'' && METABENCH_ENV_FILE=/var/metabench/app/.env node /var/metabench/app/bin/metabench.js run"));
  assert.ok(command.indexOf("base/build.sh") < command.indexOf("bin/metabench.js run"));
  assert.ok(command.includes(`echo "$rc" > ${REMOTE_EXIT_CODE_FILE}`));
  assert.ok(command.includes("trap '"));
  assert.ok(command.includes("EXIT"));
  const plain = remoteWorkerCommand({ benchmark: "examples/sha256-node", harnesses: ["codex"], repeats: 2 });
  assert.ok(plain.includes("node bin/metabench.js run"));
  assert.ok(!plain.includes("METABENCH_ENV_FILE"));
  assert.ok(!plain.includes("build.sh"));
  assert.ok(plain.includes("--repeats 2"));
});

test("parseDroplets carries tags, status, and size when present", () => {
  const rows = parseDroplets(JSON.stringify([{
    id: 9,
    name: "mbx-lego-pdf-77239",
    status: "active",
    created_at: "2026-10-02T10:00:00Z",
    size_slug: "c-4",
    tags: ["metabench", "metabench-run-mbx"],
    networks: { v4: [{ ip_address: "203.0.113.20", type: "public" }] },
  }]));
  assert.deepEqual(rows, [{
    id: "9",
    name: "mbx-lego-pdf-77239",
    publicIpv4: "203.0.113.20",
    tags: ["metabench", "metabench-run-mbx"],
    status: "active",
    createdAt: "2026-10-02T10:00:00Z",
    sizeSlug: "c-4",
  }]);
});

test("allowSshCidr finds the run firewall and appends an ssh rule", async () => {
  const calls: string[][] = [];
  const run = async (_command: string, args: string[]): Promise<ExecResult> => {
    calls.push(args);
    const text = args.join(" ");
    if (text.includes("firewall list")) return ok(JSON.stringify([{ id: "fw-9", name: firewallName("mbx") }]));
    return ok("");
  };
  await allowSshCidr(profile, "mbx", "198.51.100.7/32", run);
  const add = calls.find((args) => args.includes("add-rules"));
  assert.ok(add, "expected a firewall add-rules call");
  assert.ok(add.includes("fw-9"));
  assert.ok(add.includes("protocol:tcp,ports:22,address:198.51.100.7/32"));
  await assert.rejects(allowSshCidr(profile, "mbmissing", "198.51.100.7/32", run), /No firewall named/);
});

test("fleet syncs the bench repo and runs the benchmark from it after setup", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-fleet-bench-"));
  const syncs: Array<{ local: string; remote: string; extra?: string[] }> = [];
  const commands: string[] = [];
  try {
    const fleet = await runFleet({
      runId: "mbbench",
      provider: {
        name: "digitalocean",
        async open() {},
        async create() {
          return { id: "1", name: "one", host: "203.0.113.10", user: "root", identityFile: "/key" };
        },
        async destroyRun() {},
        async list() { return []; },
      },
      shards: [shard("lego-pdf/76917-nissan-skyline-gt-r-r34", ["claude-code"], "standard")],
      repeats: 1,
      repoDir: root,
      benchRepoDir: "/legobench",
      benchSetup: "sh /var/metabench/bench/base/build.sh",
      benchExcludes: ["/base/cache"],
      resultsDir: join(root, "results"),
      sshCidr: "203.0.113.5/32",
      sizeOf: () => "c-4",
      transport: {
        async exec(_machine, command) {
          commands.push(command);
          if (command.startsWith("systemctl")) {
            return ok("LoadState=loaded\nActiveState=inactive\nResult=success\nExecMainStatus=0\n");
          }
          return ok("");
        },
        async syncRepo(_machine, local, remote, extra) { syncs.push({ local, remote, ...(extra ? { extra } : {}) }); },
        async putFile() {},
        async fetchDir() {},
      },
      sleep: async () => {},
      pollMs: 0,
    });
    assert.equal(fleet.outcomes[0]?.ok, true);
    const benchSync = syncs.find((sync) => sync.remote === "/var/metabench/bench");
    assert.ok(benchSync, "expected a bench repo sync");
    assert.equal(benchSync.local, "/legobench");
    assert.ok(benchSync.extra?.includes("/.next") && benchSync.extra?.includes("/data"));
    assert.ok(benchSync.extra?.includes("/base/cache"));
    const appSync = syncs.find((sync) => sync.remote === "/var/metabench/app");
    assert.ok(appSync?.extra?.includes("/benchmarks") && appSync.extra?.includes("/docs"));
    const unit = commands.find((command) => command.includes("systemd-run"));
    assert.ok(unit?.includes("/var/metabench/app/bin/metabench.js run"));
    assert.ok(!unit?.includes("METABENCH_HOME"));
    assert.ok(unit?.includes("base/build.sh"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("reattach fetches finished shards, writes an audit file, and destroys on request", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-reattach-"));
  const fetched: string[] = [];
  let destroyed = false;
  try {
    await writeFile(join(root, "fleet.json"), JSON.stringify({
      schema: "metabench/fleet/v1",
      run_id: "mbx",
      provider: "digitalocean",
      created_at: "2026-10-02T10:00:00Z",
      ssh_cidr: "203.0.113.5/32",
      machines: [{
        id: "9",
        name: "mbx-lego-pdf-77239",
        host: "203.0.113.20",
        benchmark: "lego-pdf/77239-porsche-911-gt3-rs",
        harnesses: ["claude-code"],
        class: "standard",
        size: "c-4",
      }],
    }), "utf8");
    const result = await reattachFleet({
      runId: "mbx",
      provider: {
        name: "digitalocean",
        async open() {},
        async create() { throw new Error("not used"); },
        async destroyRun() { destroyed = true; },
        async list() {
          return [{ id: "9", name: "mbx-lego-pdf-77239", host: "203.0.113.20", user: "root", identityFile: "/key" }];
        },
      },
      resultsDir: root,
      destroy: true,
      transport: {
        async exec(_machine, command) {
          if (command.startsWith("systemctl")) {
            return ok("LoadState=loaded\nActiveState=inactive\nResult=success\nExecMainStatus=0\n");
          }
          return ok("");
        },
        async syncRepo() {},
        async putFile() {},
        async fetchDir(_machine, _remote, local) { fetched.push(local); },
      },
      sleep: async () => {},
      pollMs: 0,
    });
    assert.deepEqual(result.outcomes.map((outcome) => [outcome.benchmark, outcome.state, outcome.ok]), [
      ["lego-pdf/77239-porsche-911-gt3-rs", "fetched", true],
    ]);
    assert.ok(fetched.some((local) => local.endsWith(join("lego-pdf", "77239-porsche-911-gt3-rs"))));
    assert.equal(result.destroyed, true);
    assert.equal(destroyed, true);
    const audit = JSON.parse(await readFile(join(root, "fleet-fetch.json"), "utf8")) as { run_id: string; destroyed: boolean };
    assert.equal(audit.run_id, "mbx");
    assert.equal(audit.destroyed, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("reattach treats a collected unit as done via the exit-code marker", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-reattach-gc-"));
  const fetched: string[] = [];
  try {
    const result = await reattachFleet({
      runId: "mbgc",
      provider: {
        name: "digitalocean",
        async open() {},
        async create() { throw new Error("not used"); },
        async destroyRun() {},
        async list() {
          return [{ id: "9", name: "mbgc-examples-sha256-node", host: "203.0.113.20", user: "root", identityFile: "/key" }];
        },
      },
      resultsDir: root,
      transport: {
        async exec(_machine, command) {
          if (command.startsWith("systemctl")) return ok("LoadState=not-found\nActiveState=\nResult=\nExecMainStatus=\n");
          if (command.includes(REMOTE_EXIT_CODE_FILE)) return ok("1\n");
          return ok("");
        },
        async syncRepo() {},
        async putFile() {},
        async fetchDir(_machine, _remote, local) { fetched.push(local); },
      },
      sleep: async () => {},
      pollMs: 0,
    });
    assert.equal(result.outcomes[0]?.state, "fetched");
    assert.equal(result.outcomes[0]?.ok, false);
    assert.equal(result.outcomes[0]?.benchmark, "examples-sha256-node");
    assert.equal(fetched.length, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("reattach refuses to destroy running, unknown, pending, or unfetched shards", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-reattach-run-"));
  try {
    const cases = [
      { name: "running", shown: ok("LoadState=loaded\nActiveState=active\nResult=\nExecMainStatus=\n"), state: "running" },
      { name: "unknown", shown: fail("SSH connection timed out"), state: "unknown" },
      { name: "pending", shown: ok("LoadState=not-found\nActiveState=\nResult=\nExecMainStatus=\n"), state: "unknown" },
      { name: "unfetched", shown: ok("LoadState=loaded\nActiveState=inactive\nResult=success\nExecMainStatus=0\n"), fetchFails: true },
    ];
    for (const scenario of cases) {
      let destroyed = false;
      let fetches = 0;
      const run = reattachFleet({
        runId: "mbrun",
        provider: {
          name: "digitalocean",
          async open() {},
          async create() { throw new Error("not used"); },
          async destroyRun() { destroyed = true; },
          async list() {
            return [{ id: "9", name: "mbrun-examples-sha256-node", host: "203.0.113.20", user: "root", identityFile: "/key" }];
          },
        },
        resultsDir: root,
        destroy: true,
        transport: {
          async exec(_machine, command) {
            return command.startsWith("systemctl") ? scenario.shown : ok("");
          },
          async syncRepo() {},
          async putFile() {},
          async fetchDir() {
            fetches += 1;
            if (scenario.fetchFails) throw new Error("rsync failed");
          },
        },
        sleep: async () => {},
        pollMs: 0,
      });
      if (scenario.fetchFails) {
        const result = await run;
        assert.equal(result.outcomes[0]?.state, "unknown", scenario.name);
        assert.match(result.outcomes[0]?.detail ?? "", /rsync failed/, scenario.name);
        assert.equal(result.destroyed, false, scenario.name);
        assert.equal(fetches, 1, scenario.name);
      } else {
        const result = await run;
        assert.equal(result.outcomes[0]?.state, scenario.state, scenario.name);
        assert.equal(fetches, 0, scenario.name);
        assert.equal(result.destroyed, false, scenario.name);
      }
      assert.equal(destroyed, false, scenario.name);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("reattach on an empty run still honors --destroy as a cleanup backstop", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-reattach-empty-"));
  let destroyed = false;
  try {
    const result = await reattachFleet({
      runId: "mbgone",
      provider: {
        name: "digitalocean",
        async open() {},
        async create() { throw new Error("not used"); },
        async destroyRun() { destroyed = true; },
        async list() { return []; },
      },
      resultsDir: root,
      destroy: true,
      transport: {
        async exec() { return ok(""); },
        async syncRepo() {},
        async putFile() {},
        async fetchDir() {},
      },
      sleep: async () => {},
      pollMs: 0,
    });
    assert.deepEqual(result.outcomes, []);
    assert.equal(result.destroyed, true);
    assert.equal(destroyed, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("fleet finishes when the unit was collected before the first poll", async () => {
  // systemd-run --collect unloads the unit on exit; a fast failure can leave
  // LoadState=not-found at the first poll. The exit-code marker must save it.
  const root = await mkdtemp(join(tmpdir(), "metabench-fleet-gc-"));
  let fetches = 0;
  try {
    const fleet = await runFleet({
      runId: "mbfastfail",
      provider: {
        name: "digitalocean",
        async open() {},
        async create() {
          return { id: "1", name: "one", host: "203.0.113.10", user: "root", identityFile: "/key" };
        },
        async destroyRun() {},
        async list() { return []; },
      },
      shards: [shard("examples/sha256-node", ["codex"], "standard")],
      repeats: 1,
      repoDir: root,
      resultsDir: join(root, "results"),
      sshCidr: "203.0.113.5/32",
      sizeOf: () => "s-2vcpu-4gb",
      transport: {
        async exec(_machine, command) {
          if (command.startsWith("systemctl")) return ok("LoadState=not-found\nActiveState=inactive\nResult=success\nExecMainStatus=0\n");
          if (command.includes(REMOTE_EXIT_CODE_FILE)) return ok("2\n");
          return ok("");
        },
        async syncRepo() {},
        async putFile() {},
        async fetchDir() { fetches += 1; },
      },
      sleep: async () => {},
      pollMs: 0,
    });
    assert.equal(fleet.outcomes[0]?.ok, false);
    assert.match(fleet.outcomes[0]?.error ?? "", /exit-code=2/);
    assert.equal(fetches, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
