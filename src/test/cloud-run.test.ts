import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ExecResult } from "../util/exec.js";
import {
  createDigitalOceanProvider,
  dropletCreateArgs,
  firewallCreateArgs,
  firewallName,
  parseDroplets,
  runTag,
  type DigitalOceanProfile,
} from "../cloud/digitalocean.js";
import type { CloudProvider, CloudMachine } from "../cloud/provider.js";
import { CloudRunAborted, runFleet } from "../cloud/run.js";
import { gradeDeferredResults } from "../runner/orchestrator.js";
import type { CloudShard } from "../cloud/plan.js";
import type { FleetTransport } from "../cloud/worker.js";

const profile: DigitalOceanProfile = {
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
