import type { Command } from "commander";
import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { getAdapter, listAdapters } from "../adapters/registry.js";
import { discoverBenchmarks, findBenchmarkRoots, resolveBenchmark } from "../benchmarks/discovery.js";
import { findInstruction, type MachineClass } from "../benchmarks/manifest.js";
import { agentTimeoutMs, stageTimeoutMs } from "../runner/stage.js";
import { killDetachedChildrenSync } from "../util/exec.js";
import {
  assertIdentityFile,
  createDigitalOceanProvider,
  loadDigitalOceanProfile,
  requireDigitalOceanAccount,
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
import { CloudRunAborted, runFleet, type ShardOutcome } from "./run.js";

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
    .option("--judge <where>", "Grade on the VM (cloud) or in local Docker after fetch (local)", "cloud")
    .action(async (opts) => {
      await runCloud(opts, deps);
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
    for (const harness of selectedHarnesses) getAdapter(harness, { model: opts.model });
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
    const envFile = await resolveEnvFile(opts.envFile, selectedHarnesses);
    const sshCidr = await resolveSshCidr(process.env);
    const resultsDir = resolve(opts.resultsDir ?? join(process.cwd(), "results", "cloud", runId));
    const knownHosts = await mkdtemp(join(tmpdir(), "metabench-cloud-hosts-"));
    let stop = false;
    const onSignal = (signal: NodeJS.Signals): void => {
      if (stop) {
        killDetachedChildrenSync();
        process.exit(signal === "SIGINT" ? 130 : 143);
      }
      stop = true;
      killDetachedChildrenSync();
      deps.log(`${signal} — deleting ${providerName} machines for ${runId}`, "warning");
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
        ...(envFile ? { envFile } : {}),
        resultsDir,
        sshCidr,
        sizeOf: (shard) => account.sizes[shard.class],
        ...(opts.model ? { model: opts.model } : {}),
        judge,
        knownHostsFile: join(knownHosts, "known_hosts"),
        log: (message) => deps.log(message),
        shouldStop: () => stop,
      });
      emitResult(deps, { runId, resultsDir, outcomes: fleet.outcomes, reportDir: fleet.reportDir, aborted: stop });
      if (stop) process.exitCode = 130;
      else if (fleet.outcomes.some((outcome) => !outcome.ok)) process.exitCode = 1;
    } catch (err) {
      if (err instanceof CloudRunAborted || stop) {
        deps.fail(`cloud run ${runId} aborted`, "cloud run");
        process.exitCode = 130;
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
