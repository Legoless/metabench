import type { Command } from "commander";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { getAdapter, listAdapters } from "../adapters/registry.js";
import { discoverBenchmarks, findBenchmarkRoots, resolveBenchmark } from "../benchmarks/discovery.js";
import { findInstruction, type MachineClass } from "../benchmarks/manifest.js";
import { agentTimeoutMs, stageTimeoutMs } from "../runner/stage.js";
import { killDetachedChildrenSync } from "../util/exec.js";
import { parseDotenv } from "../util/dotenv.js";
import {
  allowSshCidr,
  assertIdentityFile,
  createDigitalOceanProvider,
  createSshCidrRefresher,
  listMetabenchDroplets,
  loadDigitalOceanProfile,
  requireDigitalOceanAccount,
  runTag,
} from "./digitalocean.js";
import {
  createCloudRunId,
  fleetDeadlineMs,
  isCloudRunId,
  parseCloudRepeats,
  parseSshCidr,
  planShards,
  type CloudShard,
} from "./plan.js";
import { CloudRunAborted, probeUnit, reattachFleet, runFleet, type ShardOutcome } from "./run.js";
import { createSshTransport } from "./worker.js";

export interface CloudCliDeps {
  isJson: () => boolean;
  fail: (message: string, command: string) => void;
  log: (message: string, tone?: "info" | "success" | "warning" | "error") => void;
}

export function registerCloudCommands(program: Command, deps: CloudCliDeps): void {
  const cloud = program.command("cloud").description("Run a benchmark matrix on cloud VMs");
  cloud.action(() => {
    cloud.outputHelp();
    process.exitCode = 1;
  });

  cloud
    .command("run")
    .description("Create one VM per benchmark, run Metabench there, then delete the VMs")
    .option("--provider <name>", "Cloud provider", "digitalocean")
    .option("--harness <name>", "Harness adapter name (repeatable)", collect, [])
    .option("--benchmark <slug>", 'Benchmark slug as "suite/task" (repeatable)', collect, [])
    .option("--all", "Run every selected harness against every selected benchmark")
    .option("--repeats <n>", "Repeats per harness on each machine", "1")
    .option("--model <model>", "Model alias (single-harness runs only)")
    .option("--dry-run", "Print the machine plan and exit without creating VMs")
    .option("--env-file <path>", "Env file copied to each VM (default: ./.env or METABENCH_ENV_FILE)")
    .option("--results-dir <path>", "Local directory for shard results and fleet.json")
    .option("--repo <path>", "Checkout to copy onto each VM", process.cwd())
    .option("--bench-repo <path>", "Second checkout synced to /var/metabench/bench; the benchmark run starts there, so its benchmarks/ and .metabench/ are discovered")
    .option("--bench-setup <cmd>", "Shell command run on each VM before the benchmark run (e.g. build a base image)")
    .option("--bench-exclude <pattern>", "Extra root-anchored rsync exclude for the bench repo (repeatable)", collect, [])
    .option("--judge <where>", "Grade on the VM (cloud) or in local Docker after fetch (local)", "cloud")
    .action(async (opts) => {
      await runCloud(opts, deps);
    });

  cloud
    .command("list")
    .description("List metabench cloud machines, optionally probing one run's unit state")
    .argument("[run-id]", "Run id printed by cloud run (mb...)")
    .option("--provider <name>", "Cloud provider", "digitalocean")
    .action(async (runId: string | undefined, opts: { provider?: string }) => {
      await listCloud(runId, opts.provider ?? "digitalocean", deps);
    });

  cloud
    .command("fetch")
    .description("Reattach to a cloud run whose coordinator went away: fetch finished shards, then optionally grade and destroy")
    .argument("<run-id>", "Run id printed by cloud run (mb...)")
    .option("--provider <name>", "Cloud provider", "digitalocean")
    .option("--results-dir <path>", "Local directory for shard results (default: results/cloud/<run-id>)")
    .option("--wait <minutes>", "Poll still-running shards up to this many minutes before fetching", "0")
    .option("--destroy", "Delete the run's VMs, firewall, and tag once nothing is running")
    .option("--judge <where>", "Grade fetched repeats locally after fetch (local)", "cloud")
    .option("--allow-my-ip", "Append this machine's current public IPv4 to the run's SSH firewall")
    .option("--no-allow-my-ip", "Do not update the SSH firewall automatically when fetching", true)
    .action(async (runId: string, opts) => {
      await fetchCloud(runId, opts, deps);
    });

  cloud
    .command("destroy")
    .description("Delete any VMs, firewall, and tag still left for a cloud run")
    .argument("<run-id>", "Run id printed by cloud run (mb...)")
    .option("--provider <name>", "Cloud provider", "digitalocean")
    .action(async (runId: string, opts: { provider?: string }) => {
      await destroyCloud(runId, opts.provider ?? "digitalocean", deps);
    });
}

async function runCloud(opts: {
  provider?: string;
  harness?: string[];
  benchmark?: string[];
  all?: boolean;
  repeats?: string;
  model?: string;
  dryRun?: boolean;
  envFile?: string;
  resultsDir?: string;
  repo?: string;
  benchRepo?: string;
  benchSetup?: string;
  benchExclude?: string[];
  judge?: string;
}, deps: CloudCliDeps): Promise<void> {
  const providerName = opts.provider ?? "digitalocean";
  if (providerName !== "digitalocean") {
    deps.fail(`Unknown cloud provider "${providerName}". Available: digitalocean`, "cloud run");
    return;
  }
  const judge = opts.judge ?? "cloud";
  if (judge !== "cloud" && judge !== "local") {
    deps.fail("--judge must be cloud or local", "cloud run");
    return;
  }
  const repeats = parseCloudRepeats(opts.repeats);
  if (repeats === undefined) {
    deps.fail("--repeats must be a whole number between 1 and 100", "cloud run");
    return;
  }
  const harnesses = optionValues(opts.harness);
  const benchmarks = optionValues(opts.benchmark);
  const matrix = opts.all === true || harnesses.length > 1 || benchmarks.length > 1;
  if (!matrix && (harnesses.length !== 1 || benchmarks.length !== 1)) {
    deps.fail("cloud run requires --harness and --benchmark, or pass --all", "cloud run");
    return;
  }
  let selectedHarnesses: string[];
  let selectedBenchmarks: string[];
  try {
    const roots = await findBenchmarkRoots(process.cwd());
    selectedHarnesses = harnesses.length > 0 ? harnesses : listAdapters();
    selectedBenchmarks = benchmarks.length > 0
      ? benchmarks
      : (await discoverBenchmarks(roots)).map((benchmark) => `${benchmark.suite}/${benchmark.task}`);
    if (selectedHarnesses.length === 0 || selectedBenchmarks.length === 0) {
      throw new Error("cloud run has no harnesses or benchmarks to schedule");
    }
    if (opts.model && selectedHarnesses.length > 1) {
      throw new Error("--model cannot be used with multiple harnesses");
    }
    const envFile = await resolveEnvFile(opts.envFile, selectedHarnesses);
    const workerEnv: NodeJS.ProcessEnv = envFile ? parseDotenv(await readFile(envFile, "utf8")) : {};
    if (selectedHarnesses.includes("echo")) workerEnv.METABENCH_TEST_ECHO_ADAPTER = "1";
    for (const harness of selectedHarnesses) getAdapter(harness, { model: opts.model, env: workerEnv });
    const resolved = new Map<string, { class: MachineClass; agentTimeoutMs: number; judgeTimeoutMs: number }>();
    for (const slug of selectedBenchmarks) {
      const loaded = await resolveBenchmark(roots, slug);
      const instruction = findInstruction(loaded.manifest);
      resolved.set(slug, {
        class: loaded.manifest.resources?.class ?? "standard",
        agentTimeoutMs: agentTimeoutMs(instruction),
        judgeTimeoutMs: stageTimeoutMs(instruction, "judge"),
      });
    }
    const profile = await loadDigitalOceanProfile();
    const shards: CloudShard[] = planShards(
      selectedBenchmarks.map((slug) => ({ slug, class: resolved.get(slug)!.class })),
      selectedHarnesses,
    ).map((shard) => {
      const timing = resolved.get(shard.benchmark)!;
      return { ...shard, agentTimeoutMs: timing.agentTimeoutMs, judgeTimeoutMs: timing.judgeTimeoutMs };
    });
    const runId = createCloudRunId();
    if (opts.dryRun) {
      emitPlan(deps, { runId, profile, shards, repeats, judge });
      return;
    }
    const account = requireDigitalOceanAccount(profile);
    await assertIdentityFile(account.identityFile);
    const repoDir = resolve(opts.repo ?? process.cwd());
    await access(join(repoDir, "package.json"));
    let benchRepoDir: string | undefined;
    if (opts.benchRepo) {
      benchRepoDir = resolve(opts.benchRepo);
      await access(join(benchRepoDir, "benchmarks")).catch(() => {
        throw new Error(`--bench-repo ${benchRepoDir} has no benchmarks directory`);
      });
    } else if (opts.benchSetup) {
      throw new Error("--bench-setup requires --bench-repo");
    }
    const sshCidr = await resolveSshCidr(process.env);
    const resultsDir = resolve(opts.resultsDir ?? join(process.cwd(), "results", "cloud", runId));
    const knownHosts = await mkdtemp(join(tmpdir(), "metabench-cloud-hosts-"));
    let stopSignal: NodeJS.Signals | undefined;
    const onSignal = (signal: NodeJS.Signals): void => {
      if (stopSignal) {
        killDetachedChildrenSync();
        process.exit(signal === "SIGINT" ? 130 : 143);
      }
      stopSignal = signal;
      killDetachedChildrenSync();
      deps.log(signal === "SIGTERM"
        ? `${signal} — leaving ${providerName} machines for ${runId} running; reattach with metabench cloud fetch ${runId}`
        : `${signal} — deleting ${providerName} machines for ${runId}`, "warning");
    };
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
    deps.log(`cloud run ${runId}: ${shards.length} machine(s) on ${providerName} ${account.region}`, "info");
    try {
      const fleet = await runFleet({
        runId,
        provider: createDigitalOceanProvider(account),
        shards,
        repeats,
        repoDir,
        ...(benchRepoDir ? { benchRepoDir } : {}),
        ...(opts.benchSetup ? { benchSetup: opts.benchSetup } : {}),
        ...(opts.benchExclude?.length ? { benchExcludes: opts.benchExclude } : {}),
        ...(envFile ? { envFile } : {}),
        resultsDir,
        sshCidr,
        sizeOf: (shard) => account.sizes[shard.class],
        ...(opts.model ? { model: opts.model } : {}),
        judge,
        transport: createSshTransport(join(knownHosts, "known_hosts"), undefined, {
          recoverConnection: createSshCidrRefresher({
            initialCidr: sshCidr,
            resolveCidr: () => resolveSshCidr(process.env),
            allowCidr: (cidr) => allowSshCidr(account, runId, cidr),
            log: (cidr) => deps.log(`allowed ssh from ${cidr} for ${runId}`, "info"),
          }),
        }),
        knownHostsFile: join(knownHosts, "known_hosts"),
        log: (message) => deps.log(message),
        shouldStop: () => stopSignal !== undefined,
        preserveOnStop: () => stopSignal === "SIGTERM",
      });
      emitResult(deps, { runId, resultsDir, outcomes: fleet.outcomes, reportDir: fleet.reportDir, aborted: stopSignal !== undefined });
      if (stopSignal) process.exitCode = stopSignal === "SIGTERM" ? 143 : 130;
      else if (fleet.outcomes.some((outcome) => !outcome.ok)) process.exitCode = 1;
    } catch (err) {
      if (err instanceof CloudRunAborted || stopSignal) {
        deps.fail(stopSignal === "SIGTERM"
          ? `cloud run ${runId} detached; machines left running; reattach with metabench cloud fetch ${runId}`
          : `cloud run ${runId} aborted`, "cloud run");
        process.exitCode = stopSignal === "SIGTERM" ? 143 : 130;
        return;
      }
      throw err;
    } finally {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
      await rm(knownHosts, { recursive: true, force: true });
    }
  } catch (err) {
    deps.fail(err instanceof Error ? err.message : String(err), "cloud run");
  }
}

async function destroyCloud(runId: string, providerName: string, deps: CloudCliDeps): Promise<void> {
  if (providerName !== "digitalocean") {
    deps.fail(`Unknown cloud provider "${providerName}". Available: digitalocean`, "cloud destroy");
    return;
  }
  if (!isCloudRunId(runId)) {
    deps.fail(`Not a cloud run id: ${runId}`, "cloud destroy");
    return;
  }
  try {
    const account = requireDigitalOceanAccount(await loadDigitalOceanProfile());
    await createDigitalOceanProvider(account).destroyRun(runId);
    if (deps.isJson()) {
      console.log(JSON.stringify({ ok: true, run_id: runId, provider: providerName }, null, 2));
    } else {
      deps.log(`deleted ${providerName} resources for ${runId}`, "success");
    }
  } catch (err) {
    deps.fail(err instanceof Error ? err.message : String(err), "cloud destroy");
  }
}

async function listCloud(runId: string | undefined, providerName: string, deps: CloudCliDeps): Promise<void> {
  if (providerName !== "digitalocean") {
    deps.fail(`Unknown cloud provider "${providerName}". Available: digitalocean`, "cloud list");
    return;
  }
  if (runId !== undefined && !isCloudRunId(runId)) {
    deps.fail(`Not a cloud run id: ${runId}`, "cloud list");
    return;
  }
  try {
    const account = requireDigitalOceanAccount(await loadDigitalOceanProfile());
    if (runId === undefined) {
      const droplets = await listMetabenchDroplets(account);
      const prefix = runTag("");
      const runs = new Map<string, typeof droplets>();
      for (const droplet of droplets) {
        const tag = (droplet.tags ?? []).find((item) => item.startsWith(prefix));
        const key = tag ? tag.slice(prefix.length) : "-";
        runs.set(key, [...(runs.get(key) ?? []), droplet]);
      }
      if (deps.isJson()) {
        console.log(JSON.stringify({
          ok: true,
          context: account.context,
          runs: [...runs.entries()].map(([id, machines]) => ({ run_id: id, machines })),
        }, null, 2));
        return;
      }
      if (runs.size === 0) {
        deps.log(`no metabench machines on digitalocean context ${account.context}`, "info");
        return;
      }
      for (const [run, machines] of [...runs.entries()].sort(([a], [b]) => a.localeCompare(b))) {
        deps.log(`${run}:`, "info");
        for (const machine of machines) {
          deps.log(`  ${machine.name}  ${machine.publicIpv4 ?? "-"}  ${machine.sizeSlug ?? "-"}  ${machine.status ?? "-"}  created ${machine.createdAt ?? "-"}`);
        }
      }
      return;
    }
    const provider = createDigitalOceanProvider(account);
    const machines = await provider.list(runId);
    const resultsDir = join(process.cwd(), "results", "cloud", runId);
    const localResults = await access(resultsDir).then(() => true, () => false);
    if (machines.length === 0 && !deps.isJson()) {
      deps.log(`no machines for ${runId} on digitalocean context ${account.context}`, "info");
      if (localResults) deps.log(`local results: ${resultsDir}`, "info");
      return;
    }
    if (machines.length > 0) await assertIdentityFile(account.identityFile);
    const knownHosts = await mkdtemp(join(tmpdir(), "metabench-cloud-hosts-"));
    try {
      const transport = createSshTransport(join(knownHosts, "known_hosts"));
      const listed: Array<{ id: string; name: string; publicIpv4: string; unit: Awaited<ReturnType<typeof probeUnit>> }> = [];
      for (const machine of machines) {
        const probe = await probeUnit(transport, machine)
          .catch((err: unknown) => ({ state: "unknown" as const, ok: false, detail: err instanceof Error ? err.message : String(err) }));
        listed.push({ id: machine.id, name: machine.name, publicIpv4: machine.host, unit: probe });
        if (!deps.isJson()) deps.log(`${machine.name}  ${machine.host}  ${probe.state}  ${probe.detail}`);
      }
      if (deps.isJson()) {
        console.log(JSON.stringify({
          ok: true,
          context: account.context,
          runs: [{ run_id: runId, machines: listed }],
          local_results: localResults ? resultsDir : null,
        }, null, 2));
      } else {
        deps.log(localResults ? `local results: ${resultsDir}` : "no local results yet", "info");
      }
    } finally {
      await rm(knownHosts, { recursive: true, force: true });
    }
  } catch (err) {
    deps.fail(err instanceof Error ? err.message : String(err), "cloud list");
  }
}

async function fetchCloud(runId: string, opts: {
  provider?: string;
  resultsDir?: string;
  wait?: string;
  destroy?: boolean;
  judge?: string;
  allowMyIp?: boolean;
}, deps: CloudCliDeps): Promise<void> {
  const providerName = opts.provider ?? "digitalocean";
  if (providerName !== "digitalocean") {
    deps.fail(`Unknown cloud provider "${providerName}". Available: digitalocean`, "cloud fetch");
    return;
  }
  if (!isCloudRunId(runId)) {
    deps.fail(`Not a cloud run id: ${runId}`, "cloud fetch");
    return;
  }
  const judge = opts.judge ?? "cloud";
  if (judge !== "cloud" && judge !== "local") {
    deps.fail("--judge must be cloud or local", "cloud fetch");
    return;
  }
  const waitMinutes = Number(String(opts.wait ?? "0").trim());
  if (!Number.isFinite(waitMinutes) || waitMinutes < 0 || waitMinutes > 720) {
    deps.fail("--wait must be between 0 and 720 minutes", "cloud fetch");
    return;
  }
  try {
    const account = requireDigitalOceanAccount(await loadDigitalOceanProfile());
    await assertIdentityFile(account.identityFile);
    const provider = createDigitalOceanProvider(account);
    const machines = await provider.list(runId);
    const refreshAccess = opts.allowMyIp !== false && machines.length > 0
      ? createSshCidrRefresher({
        resolveCidr: () => resolveSshCidr(process.env),
        allowCidr: (cidr) => allowSshCidr(account, runId, cidr),
        log: (cidr) => deps.log(`allowed ssh from ${cidr} for ${runId}`, "info"),
      })
      : undefined;
    await refreshAccess?.();
    const resultsDir = resolve(opts.resultsDir ?? join(process.cwd(), "results", "cloud", runId));
    const knownHosts = await mkdtemp(join(tmpdir(), "metabench-cloud-hosts-"));
    let stop = false;
    const onSignal = (): void => {
      if (stop) {
        killDetachedChildrenSync();
        process.exit(130);
      }
      stop = true;
      deps.log("interrupt — stopping the wait; VMs are left running", "warning");
    };
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
    try {
      const result = await reattachFleet({
        runId,
        provider: { ...provider, list: async () => machines },
        transport: createSshTransport(join(knownHosts, "known_hosts"), undefined, { recoverConnection: refreshAccess }),
        resultsDir,
        waitMs: waitMinutes * 60_000,
        judge,
        destroy: opts.destroy === true,
        knownHostsFile: join(knownHosts, "known_hosts"),
        log: (message) => deps.log(message),
        shouldStop: () => stop,
      });
      if (deps.isJson()) {
        console.log(JSON.stringify({
          ok: result.outcomes.every((outcome) => outcome.state === "not_started" || (outcome.state === "fetched" && outcome.ok !== false)),
          run_id: runId,
          results: resultsDir,
          ...(result.reportDir ? { report: result.reportDir } : {}),
          destroyed: result.destroyed,
          outcomes: result.outcomes,
        }, null, 2));
      } else {
        if (result.outcomes.length === 0) deps.log(`no machines for ${runId} on digitalocean context ${account.context}`, "info");
        for (const outcome of result.outcomes) {
          const label = outcome.state === "fetched" ? (outcome.ok === false ? "fetched (unit failed)" : "fetched") : outcome.state;
          const tone = outcome.state === "fetched" ? (outcome.ok === false ? "error" : "success") : outcome.state === "running" || outcome.state === "not_started" ? "warning" : "error";
          deps.log(`${outcome.benchmark} ${label}: ${outcome.detail}`, tone);
        }
        if (result.outcomes.some((outcome) => outcome.state === "running")) {
          deps.log("some shards are still running — re-run fetch later or with --wait", "warning");
        }
        if (result.reportDir) deps.log(`report in ${result.reportDir}`, "success");
        if (result.destroyed) deps.log(`deleted digitalocean resources for ${runId}`, "success");
      }
      if (result.outcomes.some((outcome) => outcome.state === "unknown" || (outcome.state === "fetched" && outcome.ok === false))) {
        process.exitCode = 1;
      }
    } finally {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
      await rm(knownHosts, { recursive: true, force: true });
    }
  } catch (err) {
    deps.fail(err instanceof Error ? err.message : String(err), "cloud fetch");
  }
}

function emitPlan(deps: CloudCliDeps, input: {
  runId: string;
  profile: Awaited<ReturnType<typeof loadDigitalOceanProfile>>;
  shards: CloudShard[];
  repeats: number;
  judge: "cloud" | "local";
}): void {
  const shards = input.shards.map((shard) => ({
    benchmark: shard.benchmark,
    class: shard.class,
    size: input.profile.sizes[shard.class],
    harnesses: shard.harnesses,
    deadline_seconds: Math.ceil(fleetDeadlineMs({
      repeats: input.repeats,
      harnessCount: shard.harnesses.length,
      agentTimeoutMs: shard.agentTimeoutMs,
      judgeTimeoutMs: input.judge === "local" ? 0 : shard.judgeTimeoutMs,
    }) / 1000),
  }));
  if (deps.isJson()) {
    console.log(JSON.stringify({
      ok: true,
      dry_run: true,
      run_id: input.runId,
      provider: "digitalocean",
      region: input.profile.region,
      repeats: input.repeats,
      judge: input.judge,
      shards,
    }, null, 2));
    return;
  }
  deps.log(
    `digitalocean ${input.profile.region}: ${shards.length} machine(s), repeat=${input.repeats}, judge=${input.judge}`,
    "info",
  );
  for (const shard of shards) {
    deps.log(`  ${shard.class} ${shard.size}  ${shard.benchmark}  ${shard.harnesses.join(", ")}`);
  }
  deps.log("dry run — no droplets created", "success");
}

function emitResult(deps: CloudCliDeps, input: {
  runId: string;
  resultsDir: string;
  outcomes: ShardOutcome[];
  reportDir?: string;
  aborted: boolean;
}): void {
  const ok = !input.aborted && input.outcomes.every((outcome) => outcome.ok);
  if (deps.isJson()) {
    console.log(JSON.stringify({
      ok,
      run_id: input.runId,
      results: input.resultsDir,
      ...(input.reportDir ? { report: input.reportDir } : {}),
      outcomes: input.outcomes,
    }, null, 2));
    return;
  }
  for (const outcome of input.outcomes) {
    deps.log(
      `${outcome.benchmark} ${outcome.ok ? "ok" : "failed"}${outcome.error ? `: ${outcome.error}` : ""}`,
      outcome.ok ? "success" : "error",
    );
  }
  deps.log(`results in ${input.resultsDir}`, ok ? "success" : "warning");
  if (input.reportDir) deps.log(`report in ${input.reportDir}`, "success");
}

async function resolveEnvFile(explicit: string | undefined, harnesses: readonly string[]): Promise<string | undefined> {
  const requested = explicit
    ? resolve(explicit)
    : process.env.METABENCH_ENV_FILE
      ? resolve(process.env.METABENCH_ENV_FILE)
      : resolve(process.cwd(), ".env");
  const needsSecrets = harnesses.some((harness) => harness !== "echo");
  try {
    await access(requested);
    return requested;
  } catch {
    if (!needsSecrets) return undefined;
    throw new Error(`Env file not found: ${requested}. Cloud VMs do not inherit this machine's environment.`);
  }
}

export async function resolveSshCidr(env: NodeJS.ProcessEnv, fetchImpl: typeof fetch = globalThis.fetch): Promise<string> {
  const override = env.METABENCH_CLOUD_SSH_CIDR?.trim();
  if (override) {
    const cidr = parseSshCidr(override);
    if (!cidr) throw new Error("METABENCH_CLOUD_SSH_CIDR must be a public IPv4 address with /32");
    return cidr;
  }
  const response = await fetchImpl("https://api.ipify.org", { signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error(`Could not detect this machine's public IPv4 (ipify HTTP ${response.status})`);
  const cidr = parseSshCidr(`${(await response.text()).trim()}/32`);
  if (!cidr) {
    throw new Error("Could not detect a public IPv4. Set METABENCH_CLOUD_SSH_CIDR to your egress address as x.x.x.x/32.");
  }
  return cidr;
}

function collect(value: string, previous: string[]): string[] {
  previous.push(value);
  return previous;
}

function optionValues(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String).filter(Boolean);
  if (typeof value === "string" && value.length > 0) return [value];
  return [];
}
