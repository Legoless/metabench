import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { resolveBenchmark } from "../benchmarks/discovery.js";
import {
  createCloudRunId,
  fleetDeadlineMs,
  isCloudRunId,
  parsePublicIpv4,
  parseSshCidr,
  planShards,
  rotate,
} from "../cloud/plan.js";
import { loadDigitalOceanProfile, requireDigitalOceanAccount } from "../cloud/digitalocean.js";
import { parseSystemctlShow, remoteWorkerCommand, shellQuote, workerCloudInit } from "../cloud/worker.js";

const execFileAsync = promisify(execFile);
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const benchmarksRoot = join(repoRoot, "benchmarks");
const cliPath = join(repoRoot, "bin", "metabench.js");

test("shard plan rotates harness order and sorts benchmarks", () => {
  const shards = planShards(
    [
      { slug: "mining/randomx", class: "heavy" },
      { slug: "examples/sha256-node", class: "standard" },
    ],
    ["claude-code", "codex", "grok"],
  );
  assert.deepEqual(shards.map((shard) => shard.benchmark), ["examples/sha256-node", "mining/randomx"]);
  assert.deepEqual(shards[0]?.harnesses, ["claude-code", "codex", "grok"]);
  assert.deepEqual(shards[1]?.harnesses, ["codex", "grok", "claude-code"]);
  assert.equal(shards[1]?.class, "heavy");
});

test("rotate keeps a single shard's harness order", () => {
  assert.deepEqual(rotate(["codex", "grok"], 0), ["codex", "grok"]);
});

test("fleet deadline covers every serial repeat plus setup", () => {
  assert.equal(fleetDeadlineMs({
    repeats: 2,
    harnessCount: 3,
    agentTimeoutMs: 1_000,
    judgeTimeoutMs: 500,
    setupMs: 100,
  }), 2 * 3 * 1_500 + 100);
});

test("run ids are tag-safe", () => {
  const id = createCloudRunId(1_700_000_000_000, "ab12");
  assert.equal(isCloudRunId(id), true);
  assert.equal(isCloudRunId("run/1"), false);
  assert.equal(isCloudRunId(""), false);
});

test("public IPv4 parsing rejects private and local addresses", () => {
  assert.equal(parsePublicIpv4("203.0.113.5\n"), "203.0.113.5");
  assert.equal(parsePublicIpv4("10.1.1.1"), undefined);
  assert.equal(parsePublicIpv4("192.168.1.1"), undefined);
  assert.equal(parsePublicIpv4("127.0.0.1"), undefined);
  assert.equal(parsePublicIpv4("172.16.0.1"), undefined);
  assert.equal(parseSshCidr("203.0.113.5/32"), "203.0.113.5/32");
  assert.equal(parseSshCidr("203.0.113.5/24"), undefined);
  assert.equal(parseSshCidr("10.0.0.1/32"), undefined);
});

test("worker bootstrap installs docker, git, and node and carries no secrets", () => {
  const script = workerCloudInit();
  assert.match(script, /docker\.io/);
  assert.match(script, /docker-buildx/);
  assert.match(script, /\bgit\b/);
  assert.match(script, /node_ver=24\.24\.0/);
  assert.match(script, /nodejs\.org\/dist\/v\$\{node_ver\}/);
  assert.match(script, /sha256sum -c -/);
  assert.match(script, /--strip-components=1 --no-same-owner/);
  assert.doesNotMatch(script, /nodesource/);
  assert.doesNotMatch(script, /API_KEY|BEGIN OPENSSH|identityFile/);
});

function remoteScript(command: string): string {
  const marker = "bash -lc ";
  const at = command.indexOf(marker);
  assert.ok(at >= 0);
  const quoted = command.slice(at + marker.length);
  assert.equal(quoted.startsWith("'") && quoted.endsWith("'"), true);
  return quoted.slice(1, -1).replaceAll("'\\''", "'");
}

test("remote command quotes arguments and cleans up images", () => {
  const command = remoteWorkerCommand({
    benchmark: "examples/sha256-node",
    harnesses: ["codex", "o'grok"],
    repeats: 2,
  });
  const script = remoteScript(command);
  assert.match(script, /--benchmark 'examples\/sha256-node'/);
  assert.match(script, /--harness 'o'\\''grok'/);
  assert.match(script, /--repeats 2/);
  assert.match(script, /--cleanup full/);
  assert.doesNotMatch(script, /--skip-judge/);
  assert.doesNotMatch(command, /METABENCH_TEST_ECHO_ADAPTER/);
  assert.match(shellQuote("a b"), /'a b'/);
});

test("remote command skips the judge only when grading stays local", () => {
  const local = remoteWorkerCommand({
    benchmark: "examples/sha256-node",
    harnesses: ["codex"],
    repeats: 1,
    skipJudge: true,
  });
  assert.match(remoteScript(local), /--skip-judge --results-dir/);
});

test("remote command enables the echo adapter only when it is scheduled", () => {
  const command = remoteWorkerCommand({
    benchmark: "examples/sha256-node",
    harnesses: ["echo"],
    repeats: 1,
  });
  assert.match(command, /METABENCH_TEST_ECHO_ADAPTER=1/);
});

test("systemctl show distinguishes a missing unit from a finished one", () => {
  assert.equal(parseSystemctlShow("LoadState=not-found\nActiveState=\nResult=\nExecMainStatus=\n").state, "pending");
  assert.equal(parseSystemctlShow("LoadState=loaded\nActiveState=active\nResult=\nExecMainStatus=0\n").state, "running");
  const done = parseSystemctlShow("LoadState=loaded\nActiveState=inactive\nResult=success\nExecMainStatus=0\n");
  assert.equal(done.state, "done");
  assert.equal(done.ok, true);
  const failed = parseSystemctlShow("LoadState=loaded\nActiveState=failed\nResult=exit-code\nExecMainStatus=1\n");
  assert.equal(failed.ok, false);
});

test("compile-heavy benchmarks request the larger machine", async () => {
  for (const slug of [
    "coingen/cn0",
    "coingen/cn1",
    "mining/randomx",
    "deepswe/anko-default-function-arguments",
    "kingdomslashers/pathways",
    "terminal-bench/swe-bench-astropy-separability",
  ]) {
    const loaded = await resolveBenchmark(benchmarksRoot, slug);
    assert.equal(loaded.manifest.resources?.class, "heavy", slug);
  }
  const light = await resolveBenchmark(benchmarksRoot, "examples/sha256-node");
  assert.equal(light.manifest.resources, undefined);
});

test("shipped DigitalOcean profile omits account settings", async () => {
  const raw = await readFile(join(repoRoot, "clouds", "digitalocean.json"), "utf8");
  assert.doesNotMatch(raw, /blubblub|identityFile|sshKey|98:7b:c3/);
  const root = await mkdtemp(join(tmpdir(), "metabench-cloud-shipped-"));
  try {
    const profile = await loadDigitalOceanProfile({ cwd: root, env: { HOME: root } });
    assert.equal(profile.region, "nyc3");
    assert.equal(profile.sizes.standard, "s-2vcpu-4gb");
    assert.equal(profile.sizes.heavy, "s-4vcpu-8gb");
    assert.equal(profile.context, undefined);
    assert.throws(
      () => requireDigitalOceanAccount(profile),
      /context, sshKey, identityFile/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("profile overlays and env overrides replace built-in account fields", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-cloud-profile-"));
  try {
    const builtIn = join(root, "built-in.json");
    await writeFile(builtIn, JSON.stringify({
      name: "digitalocean",
      context: "built-in",
      region: "nyc3",
      image: "ubuntu-24-04-x64",
      sshKey: "aa:bb",
      identityFile: "~/keys/id",
      sizes: { standard: "small", heavy: "large" },
    }), "utf8");
    const home = join(root, "home");
    await mkdir(join(home, "clouds"), { recursive: true });
    await writeFile(join(home, "clouds", "digitalocean.json"), JSON.stringify({
      region: "fra1",
      sizes: { standard: "overlaid" },
    }), "utf8");
    const profile = await loadDigitalOceanProfile({
      builtInPath: builtIn,
      cwd: root,
      env: {
        HOME: home,
        METABENCH_HOME: home,
        DIGITALOCEAN_CONTEXT: "from-env",
        METABENCH_CLOUD_SSH_KEY: "cc:dd",
      },
    });
    assert.equal(profile.context, "from-env");
    assert.equal(profile.region, "fra1");
    assert.equal(profile.sshKey, "cc:dd");
    assert.equal(profile.sizes.standard, "overlaid");
    assert.equal(profile.sizes.heavy, "large");
    assert.equal(profile.identityFile, join(home, "keys", "id"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("cloud run --dry-run prints sizes and does not call doctl", async () => {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("METABENCH_") && key !== "METABENCH_TEST_ECHO_ADAPTER") delete env[key];
    if (key === "DIGITALOCEAN_CONTEXT" || key === "DIGITALOCEAN_TOKEN") delete env[key];
  }
  // Isolate from ~/.metabench/clouds overlays: this test asserts the shipped defaults.
  env.METABENCH_HOME = await mkdtemp(join(tmpdir(), "metabench-cloud-plan-"));
  try {
    const envFile = join(env.METABENCH_HOME, "worker.env");
    await writeFile(envFile, 'METABENCH_CODEX_CONFIG=\'{"model_reasoning_effort":"ultra"}\'\n');
    const result = await execFileAsync(process.execPath, [
      cliPath, "cloud", "run", "--dry-run",
      "--env-file", envFile,
      "--benchmark", "examples/sha256-node",
      "--benchmark", "mining/randomx",
      "--harness", "codex",
      "--harness", "grok",
    ], { cwd: repoRoot, env, timeout: 20_000 });
    assert.match(result.stderr, /examples\/sha256-node/);
    assert.match(result.stderr, /s-2vcpu-4gb/);
    assert.match(result.stderr, /mining\/randomx/);
    assert.match(result.stderr, /s-4vcpu-8gb/);
    assert.match(result.stderr, /no droplets created/);
    assert.match(result.stderr, /judge=cloud/);
    assert.match(result.stderr, /codex, grok/);
    assert.match(result.stderr, /grok, codex/);
  } finally {
    await rm(env.METABENCH_HOME, { recursive: true, force: true });
  }
});

test("cloud run --judge local is in the plan and drops the remote judge timeout", async () => {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("METABENCH_") && key !== "METABENCH_TEST_ECHO_ADAPTER") delete env[key];
    if (key === "DIGITALOCEAN_CONTEXT" || key === "DIGITALOCEAN_TOKEN") delete env[key];
  }
  delete env.FORCE_COLOR;
  delete env.CLICOLOR;
  delete env.CLICOLOR_FORCE;
  // Isolate from ~/.metabench/clouds overlays (see the sizes test above).
  env.METABENCH_HOME = await mkdtemp(join(tmpdir(), "metabench-cloud-plan-"));
  try {
    const envFile = join(env.METABENCH_HOME, "worker.env");
    await writeFile(envFile, 'METABENCH_CODEX_CONFIG=\'{"model_reasoning_effort":"ultra"}\'\n');
    const result = await execFileAsync(process.execPath, [
      cliPath, "--json", "cloud", "run", "--dry-run", "--judge", "local",
      "--env-file", envFile,
      "--benchmark", "examples/sha256-node",
      "--harness", "codex",
    ], { cwd: repoRoot, env, timeout: 20_000 });
    const plan = JSON.parse(result.stdout) as {
      judge: string;
      dry_run: boolean;
      shards: Array<{ deadline_seconds: number }>;
    };
    assert.equal(plan.dry_run, true);
    assert.equal(plan.judge, "local");
    // 30 min agent + 45 min setup. The local judge does not extend the VM deadline.
    assert.equal(plan.shards[0]?.deadline_seconds, 75 * 60);
  } finally {
    await rm(env.METABENCH_HOME, { recursive: true, force: true });
  }
});

test("cloud effort preflight validates the selected worker env without operator overrides", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-cloud-effort-"));
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("METABENCH_") || key.startsWith("DIGITALOCEAN_")) delete env[key];
  }
  env.METABENCH_HOME = root;
  env.METABENCH_ENV_FILE = join(root, "no-host-env");
  env.METABENCH_CODEX_CONFIG = JSON.stringify({ model_reasoning_effort: "high" });
  const envFile = join(root, "worker.env");
  const args = [cliPath, "cloud", "run", "--dry-run", "--benchmark", "examples/sha256-node", "--env-file", envFile];
  const rejectedEffort = (error: unknown): boolean => {
    assert.ok(error instanceof Error);
    const stderr = String((error as { stderr?: string }).stderr ?? "");
    assert.match(stderr, /Missing or invalid effort setting/);
    assert.doesNotMatch(stderr, /private-invalid-effort|context, sshKey|identityFile/);
    return true;
  };
  try {
    await writeFile(envFile, 'METABENCH_CODEX_CONFIG=\'{"model_reasoning_effort":"private-invalid-effort"}\'\n');
    await assert.rejects(execFileAsync(process.execPath, [...args, "--harness", "codex"], { cwd: repoRoot, env, timeout: 20_000 }), rejectedEffort);

    env.METABENCH_CODEX_CONFIG = JSON.stringify({ model_reasoning_effort: "private-invalid-effort" });
    await writeFile(envFile, 'export METABENCH_CODEX_CONFIG=\'{"model_reasoning_effort":"high"}\' # worker effort\n');
    const valid = await execFileAsync(process.execPath, [...args, "--harness", "codex"], { cwd: repoRoot, env, timeout: 20_000 });
    assert.match(valid.stderr, /no droplets created/);
    await writeFile(envFile, "");
    const pinned = await execFileAsync(process.execPath, [...args, "--harness", "codex"], { cwd: repoRoot, env, timeout: 20_000 });
    assert.match(pinned.stderr, /no droplets created/, "The explicit built-in pin must survive an absent worker override");

    const profileDir = join(root, "harnesses", "cloud-missing-effort");
    await mkdir(profileDir, { recursive: true });
    await writeFile(join(profileDir, "harness.json"), JSON.stringify({ name: "cloud-missing-effort", type: "codex" }));
    env.METABENCH_CODEX_CONFIG = JSON.stringify({ model_reasoning_effort: "high" });
    await assert.rejects(execFileAsync(process.execPath, [...args, "--harness", "cloud-missing-effort"], { cwd: repoRoot, env, timeout: 20_000 }), rejectedEffort);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("cloud run rejects an unknown judge location", async () => {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.FORCE_COLOR;
  delete env.CLICOLOR;
  delete env.CLICOLOR_FORCE;
  await assert.rejects(execFileAsync(process.execPath, [
    cliPath, "cloud", "run", "--dry-run", "--judge", "remote",
    "--benchmark", "examples/sha256-node",
    "--harness", "codex",
  ], { cwd: repoRoot, env, timeout: 20_000 }), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.match(String((error as { stderr?: string }).stderr ?? ""), /--judge must be cloud or local/);
    return true;
  });
});

test("cloud list one run emits JSON for populated and empty fleets", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-cloud-list-"));
  const bin = join(root, "bin");
  const key = join(root, "identity");
  try {
    await mkdir(bin);
    await mkdir(join(root, "clouds"));
    await writeFile(key, "fixture", { mode: 0o600 });
    await writeFile(join(root, "clouds", "digitalocean.json"), JSON.stringify({
      context: "cloud-list-test", sshKey: "fixture", identityFile: key,
    }));
    await writeFile(join(bin, "doctl"), '#!/bin/sh\nprintf \'%s\\n\' "$METABENCH_TEST_DROPLETS"\n');
    await writeFile(join(bin, "ssh"), '#!/bin/sh\nprintf \'LoadState=loaded\\nActiveState=active\\nResult=\\nExecMainStatus=\\n\'\n');
    await chmod(join(bin, "doctl"), 0o755);
    await chmod(join(bin, "ssh"), 0o755);
    const droplet = {
      id: 7, name: "mbjsonlist-examples-sha256-node",
      networks: { v4: [{ ip_address: "203.0.113.20", type: "public" }] },
    };
    for (const machines of [[droplet], []]) {
      const result = await execFileAsync(process.execPath, [
        cliPath, "--json", "cloud", "list", "mbjsonlist",
      ], {
        cwd: repoRoot,
        env: {
          ...process.env, METABENCH_HOME: root, METABENCH_ENV_FILE: join(root, "absent.env"),
          DIGITALOCEAN_CONTEXT: "cloud-list-test", METABENCH_CLOUD_SSH_KEY: "fixture", METABENCH_SSH_IDENTITY: key,
          PATH: `${bin}:${process.env.PATH ?? ""}`, METABENCH_TEST_DROPLETS: JSON.stringify(machines),
        },
        timeout: 20_000,
      });
      const listed = JSON.parse(result.stdout);
      assert.equal(listed.ok, true);
      assert.equal(listed.context, "cloud-list-test");
      assert.equal(listed.runs[0].run_id, "mbjsonlist");
      assert.equal(listed.runs[0].machines.length, machines.length);
      if (machines.length > 0) {
        assert.equal(listed.runs[0].machines[0].publicIpv4, "203.0.113.20");
        assert.equal(listed.runs[0].machines[0].unit.state, "running");
      }
      assert.equal(result.stderr, "");
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  test(`cloud run ${signal} ${signal === "SIGTERM" ? "detaches without provider deletion" : "cancels and deletes provider resources"}`, { timeout: 25_000 }, async () => {
    const root = await mkdtemp(join(tmpdir(), "metabench-cloud-signal-"));
    const bin = join(root, "bin");
    const callsFile = join(root, "calls.jsonl");
    const stateFile = join(root, "firewall-name");
    const key = join(root, "identity");
    const envFile = join(root, "worker.env");
    let child: ReturnType<typeof spawn> | undefined;
    try {
      await mkdir(bin);
      await writeFile(key, "fixture", { mode: 0o600 });
      await writeFile(envFile, 'METABENCH_CODEX_CONFIG=\'{"model_reasoning_effort":"ultra"}\'\n');
      const commandFixture = `#!/usr/bin/env node
const { appendFileSync, readFileSync, writeFileSync } = require("node:fs");
const { basename } = require("node:path");
const command = basename(process.argv[1]), args = process.argv.slice(2);
appendFileSync(${JSON.stringify(callsFile)}, JSON.stringify({ command, args }) + "\\n");
if (command === "doctl") {
  if (args.includes("projects") && args.includes("list")) console.log(JSON.stringify([{ id: "p1", name: "metabench" }]));
  else if (args.includes("firewall") && args.includes("create")) writeFileSync(${JSON.stringify(stateFile)}, args[args.indexOf("--name") + 1]);
  else if (args.includes("firewall") && args.includes("list")) console.log(JSON.stringify([{ id: "fw1", name: readFileSync(${JSON.stringify(stateFile)}, "utf8") }]));
  else if (args.includes("droplet") && args.includes("create")) console.log(JSON.stringify([{ id: 1, name: args[args.indexOf("create") + 1], networks: { v4: [{ ip_address: "203.0.113.20", type: "public" }] } }]));
} else if (command === "ssh" && args.at(-1).startsWith("systemctl")) {
  console.log("LoadState=loaded\\nActiveState=active\\nResult=\\nExecMainStatus=\\n");
}
`;
      for (const command of ["doctl", "ssh", "rsync", "scp"]) {
        await writeFile(join(bin, command), commandFixture);
        await chmod(join(bin, command), 0o755);
      }
      const env: NodeJS.ProcessEnv = { ...process.env };
      for (const name of Object.keys(env)) if (name.startsWith("METABENCH_") || name.startsWith("DIGITALOCEAN_")) delete env[name];
      Object.assign(env, {
        METABENCH_HOME: root, DIGITALOCEAN_CONTEXT: "signal-test", METABENCH_CLOUD_SSH_KEY: "fixture",
        METABENCH_SSH_IDENTITY: key, METABENCH_CLOUD_PROJECT: "metabench", METABENCH_CLOUD_SSH_CIDR: "203.0.113.5/32",
        PATH: `${bin}:${process.env.PATH ?? ""}`,
      });
      child = spawn(process.execPath, [cliPath, "cloud", "run", "--harness", "codex", "--benchmark", "examples/sha256-node",
        "--env-file", envFile, "--results-dir", join(root, "results"), "--repo", repoRoot], { cwd: repoRoot, env });
      let stderr = "";
      let signalled = false;
      child.stderr!.on("data", (data: Buffer) => {
        stderr += data.toString();
        if (!signalled && stderr.includes("examples/sha256-node started")) {
          signalled = true;
          child!.kill(signal);
        }
      });
      const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveExit, reject) => {
        child!.once("error", reject);
        child!.once("close", (code, exitSignal) => resolveExit({ code, signal: exitSignal }));
      });
      assert.equal(signalled, true, stderr);
      assert.deepEqual(exit, { code: signal === "SIGTERM" ? 143 : 130, signal: null }, stderr);
      const calls = (await readFile(callsFile, "utf8")).trim().split("\n").map((line) => JSON.parse(line)) as { command: string; args: string[] }[];
      assert.ok(calls.some((call) => call.command === "ssh" && call.args.at(-1)?.startsWith("systemd-run")), "Signal occurs after remote unit launch");
      assert.equal(calls.some((call) => call.command === "doctl" && call.args.includes("delete")), signal === "SIGINT");
      if (signal === "SIGTERM") assert.match(stderr, /machines left running; reattach with metabench cloud fetch/);
      const journal = JSON.parse(await readFile(join(root, "results", "fleet.json"), "utf8")) as { machines: unknown[] };
      assert.equal(journal.machines.length, 1);
    } finally {
      if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await rm(root, { recursive: true, force: true });
    }
  });
}
