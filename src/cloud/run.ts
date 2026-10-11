import { mkdir, readFile, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { gradeDeferredResults } from "../runner/orchestrator.js";
import { buildReport, loadReportSources, writeReport } from "../results/report.js";
import { writeJsonAtomic } from "../results/writer.js";
import { fleetDeadlineMs, type CloudShard } from "./plan.js";
import type { CloudMachine, CloudProvider } from "./provider.js";
import {
  createSshTransport,
  parseSystemctlShow,
  remoteWorkerCommand,
  REMOTE_APP,
  REMOTE_EXIT_CODE_FILE,
  REMOTE_RESULTS,
  SYSTEMCTL_SHOW,
  type FleetTransport,
} from "./worker.js";

export const FLEET_SCHEMA = "metabench/fleet/v1" as const;

export class CloudRunAborted extends Error {
  constructor() {
    super("cloud run aborted");
    this.name = "CloudRunAborted";
  }
}

export interface ShardOutcome {
  benchmark: string;
  host: string;
  ok: boolean;
  fetched?: boolean;
  error?: string;
}

export interface FleetJournalMachine {
  id: string;
  name: string;
  host: string;
  benchmark: string;
  harnesses: string[];
  class: CloudShard["class"];
  size: string;
  // Written before starting the remote unit; an SSH failure can leave it running.
  launch_attempted?: boolean;
}

export interface FleetJournal {
  schema: typeof FLEET_SCHEMA;
  run_id: string;
  provider: string;
  created_at: string;
  ssh_cidr: string;
  coordinator_pid?: number;
  coordinator_host?: string;
  machines: FleetJournalMachine[];
}

export interface RunFleetOptions {
  runId: string;
  provider: CloudProvider;
  shards: CloudShard[];
  repeats: number;
  repoDir: string;
  envFile?: string;
  resultsDir: string;
  sshCidr: string;
  sizeOf: (shard: CloudShard) => string;
  model?: string;
  // Second checkout synced to REMOTE_BENCH; the benchmark run starts from it on the VM,
  // so benchmarks living outside the metabench repo are discoverable there.
  benchRepoDir?: string;
  // Extra root-anchored rsync excludes for the bench repo.
  benchExcludes?: string[];
  // Shell command run inside the unit before the benchmark run (e.g. building a
  // base image the benchmark Dockerfile is FROM).
  benchSetup?: string;
  // cloud grades on the VM. local fetches harness output and grades here.
  judge?: "cloud" | "local";
  transport?: FleetTransport;
  knownHostsFile?: string;
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
  log?: (message: string) => void;
  shouldStop?: () => boolean;
  // A coordinator shutdown detaches from workers; explicit cancellation still destroys them.
  preserveOnStop?: () => boolean;
  now?: () => Date;
}

export interface RunFleetResult {
  outcomes: ShardOutcome[];
  reportDir?: string;
}

const REMOTE_BENCH = "/var/metabench/bench";
// The bench repo is usually a working checkout: exclude build output and
// artifact stores that dwarf the actual benchmark definitions. Root-anchored
// so nested directories named the same (e.g. a task's data/) survive.
const BENCH_REPO_EXCLUDES = ["/.next", "/data"];
// With a bench repo providing discovery, the metabench
// checkout's own suites and docs site are dead weight on the VM.
const APP_REPO_EXCLUDES_WITH_BENCH_REPO = ["/benchmarks", "/docs"];

export async function runFleet(opts: RunFleetOptions): Promise<RunFleetResult> {
  const log = opts.log ?? (() => {});
  const sleep = opts.sleep ?? ((ms: number) => new Promise((resolveWait) => setTimeout(resolveWait, ms)));
  const shouldStop = opts.shouldStop ?? (() => false);
  const transport = opts.transport ?? createSshTransport(opts.knownHostsFile ?? join(opts.resultsDir, "known_hosts"));
  const pollMs = opts.pollMs ?? 15_000;
  const machines: FleetJournalMachine[] = [];
  const collected = new Set<string>();
  let journalChain = Promise.resolve();
  const outcomes: ShardOutcome[] = [];
  let opened = false;
  let cleanupError: unknown;
  let result: RunFleetResult | undefined;
  let failure: unknown;

  const updateJournal = (update: () => void): Promise<void> => {
    journalChain = journalChain.then(async () => {
      update();
      const journal: FleetJournal = {
        schema: FLEET_SCHEMA,
        run_id: opts.runId,
        provider: opts.provider.name,
        created_at: (opts.now ?? (() => new Date()))().toISOString(),
        ssh_cidr: opts.sshCidr,
        coordinator_pid: process.pid,
        coordinator_host: hostname(),
        machines,
      };
      await writeJsonAtomic(join(opts.resultsDir, "fleet.json"), journal);
    });
    return journalChain;
  };

  const remember = (machine: CloudMachine, shard: CloudShard): Promise<void> => updateJournal(() => {
    machines.push({
      id: machine.id,
      name: machine.name,
      host: machine.host,
      benchmark: shard.benchmark,
      harnesses: shard.harnesses,
      class: shard.class,
      size: opts.sizeOf(shard),
      launch_attempted: false,
    });
  });

  try {
    await mkdir(opts.resultsDir, { recursive: true });
    await opts.provider.open({ runId: opts.runId, sshCidr: opts.sshCidr });
    opened = true;
    const created = (
      await Promise.all(opts.shards.map(async (shard) => {
        if (shouldStop()) return undefined;
        try {
          const machine = await opts.provider.create({
            runId: opts.runId,
            benchmark: shard.benchmark,
            class: shard.class,
          });
          await remember(machine, shard);
          log(`${shard.benchmark} on ${machine.host} (${machine.name})`);
          return { shard, machine };
        } catch (err) {
          outcomes.push({
            benchmark: shard.benchmark,
            host: "",
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
          return undefined;
        }
      }))
    ).filter((entry): entry is { shard: CloudShard; machine: CloudMachine } => entry !== undefined);

    if (shouldStop()) throw new CloudRunAborted();
    const ran = await Promise.all(created.map(async ({ shard, machine }) => {
      let status: { ok: boolean; detail: string } | undefined;
      let fetched = false;
      try {
        if (shouldStop()) throw new CloudRunAborted();
        await prepareMachine(transport, machine, shard, opts, sleep, () => updateJournal(() => {
          machines.find((entry) => entry.id === machine.id)!.launch_attempted = true;
        }));
        log(`${shard.benchmark} started`);
        status = await waitForUnit(transport, machine, fleetDeadlineMs({
          repeats: opts.repeats,
          harnessCount: shard.harnesses.length,
          agentTimeoutMs: shard.agentTimeoutMs,
          judgeTimeoutMs: opts.judge === "local" ? 0 : shard.judgeTimeoutMs,
        }), pollMs, sleep, shouldStop, opts.now);
        await fetchShard(transport, machine, shard, opts.resultsDir);
        fetched = true;
        collected.add(machine.id);
        log(`${shard.benchmark} ${status.ok ? "finished" : "failed"} (${status.detail})`);
        return {
          benchmark: shard.benchmark,
          host: machine.host,
          ok: status.ok,
          fetched,
          ...(status.ok ? {} : { error: status.detail }),
        } satisfies ShardOutcome;
      } catch (err) {
        if (!(err instanceof CloudRunAborted) && !shouldStop()) {
          const attempted = machines.find((entry) => entry.id === machine.id)?.launch_attempted;
          if (!status && attempted) {
            const observed = await probeUnit(transport, machine).catch(() => undefined);
            if (observed?.state === "done") status = observed;
          }
          if (status || !attempted) {
            fetched = await fetchShard(transport, machine, shard, opts.resultsDir).then(() => true, () => false);
            if (status && fetched) collected.add(machine.id);
          }
        }
        return {
          benchmark: shard.benchmark,
          host: machine.host,
          ok: status && fetched ? status.ok : false,
          fetched,
          ...((status && fetched && status.ok) ? {} : {
            error: status && fetched ? status.detail : err instanceof Error ? err.message : String(err),
          }),
        } satisfies ShardOutcome;
      }
    }));
    outcomes.push(...ran);
    if (shouldStop()) throw new CloudRunAborted();
    if (opts.judge === "local") await gradeDeferredResults(opts.resultsDir);
    const reportDir = await writeFleetReport(opts.resultsDir);
    result = { outcomes, ...(reportDir ? { reportDir } : {}) };
  } catch (err) {
    failure = err;
  } finally {
    const uncollected = machines.filter((machine) => machine.launch_attempted && !collected.has(machine.id));
    const cancelled = shouldStop() && !opts.preserveOnStop?.();
    if (opened && (cancelled || uncollected.length === 0)) {
      try {
        await opts.provider.destroyRun(opts.runId);
      } catch (err) {
        cleanupError = err;
      }
    } else if (opened) {
      log(`not destroying ${opts.runId}: ${uncollected.length} shard(s) not finished and fully fetched; recover with metabench cloud fetch ${opts.runId} --destroy`);
    }
  }
  if (cleanupError) throw cleanupError;
  if (failure) throw failure;
  if (!result) throw new Error("cloud run produced no result");
  return result;
}

async function prepareMachine(
  transport: FleetTransport,
  machine: CloudMachine,
  shard: CloudShard,
  opts: RunFleetOptions,
  sleep: (ms: number) => Promise<void>,
  beforeLaunch: () => Promise<void>,
): Promise<void> {
  await waitForSsh(transport, machine, opts.shouldStop ?? (() => false), sleep);
  const init = await transport.exec(machine, "cloud-init status --wait", 20 * 60_000);
  if (init.exitCode !== 0 || init.timedOut) {
    const detail = init.stderr.trim() || init.stdout.trim();
    throw new Error(`cloud-init failed on ${machine.host}${detail ? `: ${detail}` : ""}`);
  }
  await transport.syncRepo(
    machine,
    opts.repoDir,
    REMOTE_APP,
    opts.benchRepoDir ? APP_REPO_EXCLUDES_WITH_BENCH_REPO : undefined,
  );
  if (opts.benchRepoDir) {
    await transport.syncRepo(
      machine,
      opts.benchRepoDir,
      REMOTE_BENCH,
      [...BENCH_REPO_EXCLUDES, ...(opts.benchExcludes ?? [])],
    );
  }
  if (opts.envFile) {
    await transport.putFile(machine, opts.envFile, `${REMOTE_APP}/.env`);
  }
  if (opts.shouldStop?.()) throw new CloudRunAborted();
  await beforeLaunch();
  if (opts.shouldStop?.()) throw new CloudRunAborted();
  const started = await transport.exec(machine, remoteWorkerCommand({
    benchmark: shard.benchmark,
    harnesses: shard.harnesses,
    repeats: opts.repeats,
    ...(opts.model ? { model: opts.model } : {}),
    ...(opts.judge === "local" ? { skipJudge: true } : {}),
    ...(opts.benchRepoDir ? { benchDir: REMOTE_BENCH } : {}),
    ...(opts.benchSetup ? { setupCmd: opts.benchSetup } : {}),
  }), 60_000);
  if (started.exitCode !== 0 || started.timedOut) {
    const detail = started.stderr.trim() || started.stdout.trim();
    throw new Error(`failed to start ${shard.benchmark} on ${machine.host}${detail ? `: ${detail}` : ""}`);
  }
}

async function waitForSsh(
  transport: FleetTransport,
  machine: CloudMachine,
  shouldStop: () => boolean,
  sleep: (ms: number) => Promise<void>,
): Promise<void> {
  let last = "ssh did not connect";
  for (let attempt = 1; attempt <= 36; attempt += 1) {
    if (shouldStop()) throw new CloudRunAborted();
    const probe = await transport.exec(machine, "true", 30_000);
    if (probe.exitCode === 0 && !probe.timedOut) return;
    last = probe.stderr.trim() || probe.stdout.trim() || last;
    await sleep(5_000);
  }
  throw new Error(`ssh to ${machine.host} failed: ${last}`);
}

async function waitForUnit(
  transport: FleetTransport,
  machine: CloudMachine,
  deadlineMs: number,
  pollMs: number,
  sleep: (ms: number) => Promise<void>,
  shouldStop: () => boolean,
  now: () => Date = () => new Date(),
): Promise<{ ok: boolean; detail: string }> {
  const started = now().getTime();
  let last = "unit has not reported yet";
  while (now().getTime() - started < deadlineMs) {
    if (shouldStop()) throw new CloudRunAborted();
    // probeUnit consults the exit-code marker, so a unit that failed early and
    // was unloaded by --collect still resolves to done instead of pending.
    const status = await probeUnit(transport, machine);
    if (shouldStop()) throw new CloudRunAborted();
    last = status.detail;
    if (status.state === "done") return { ok: status.ok, detail: status.detail };
    await sleep(pollMs);
  }
  throw new Error(`timed out waiting for ${machine.name}: ${last}`);
}

export async function fetchShard(
  transport: FleetTransport,
  machine: CloudMachine,
  shard: CloudShard,
  resultsDir: string,
): Promise<void> {
  const local = join(resultsDir, shard.benchmark);
  await mkdir(local, { recursive: true });
  await transport.fetchDir(machine, REMOTE_RESULTS, local);
  const log = await transport.exec(machine, "journalctl -u metabench --no-pager -o cat", 60_000);
  if (log.exitCode !== 0 || log.timedOut) {
    throw new Error(`runner log fetch failed on ${machine.host}: ${log.stderr.trim() || "SSH command did not complete"}`);
  }
  if (log.stdout) await writeFile(join(local, "runner.log"), log.stdout, "utf8");
}

export async function writeFleetReport(resultsDir: string): Promise<string | undefined> {
  const results = await loadReportSources([resultsDir]);
  if (results.length === 0) return undefined;
  const reportDir = join(resultsDir, "report");
  await writeReport(reportDir, buildReport(results));
  return reportDir;
}

export const FLEET_FETCH_SCHEMA = "metabench/fleet-fetch/v1" as const;

export interface ReattachOptions {
  runId: string;
  provider: CloudProvider;
  resultsDir: string;
  // 0 (default) probes once; >0 polls a still-running unit up to this fresh deadline.
  waitMs?: number;
  judge?: "cloud" | "local";
  destroy?: boolean;
  transport?: FleetTransport;
  knownHostsFile?: string;
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
  log?: (message: string) => void;
  shouldStop?: () => boolean;
  now?: () => Date;
}

export interface ReattachShardOutcome {
  benchmark: string;
  host: string;
  state: "fetched" | "running" | "unknown" | "not_started";
  ok?: boolean;
  detail: string;
}

export interface ReattachResult {
  outcomes: ReattachShardOutcome[];
  reportDir?: string;
  destroyed: boolean;
}

// Reattach to a fleet whose coordinator went away: discover the run's machines
// by tag, fetch whatever each finished shard produced, grade/report locally as
// requested, and optionally destroy the run. Read-only towards the VMs unless
// destroy is set; rsync fetches are idempotent, so re-running fetch is safe.
export async function reattachFleet(opts: ReattachOptions): Promise<ReattachResult> {
  const log = opts.log ?? (() => {});
  const sleep = opts.sleep ?? ((ms: number) => new Promise((resolveWait) => setTimeout(resolveWait, ms)));
  const shouldStop = opts.shouldStop ?? (() => false);
  const transport = opts.transport ?? createSshTransport(opts.knownHostsFile ?? join(opts.resultsDir, "known_hosts"));
  const pollMs = opts.pollMs ?? 15_000;
  const waitMs = opts.waitMs ?? 0;
  await mkdir(opts.resultsDir, { recursive: true });

  const machines = await opts.provider.list(opts.runId);
  // fleet.json, when present, maps the slugified droplet name back to the real
  // suite/task slug; without it the slugified form is used as the directory name.
  const { machines: journalMachines, coordinatorStopped } = await readFleetJournalMachines(opts.resultsDir, opts.runId);

  const outcomes: ReattachShardOutcome[] = await Promise.all(machines.map(async (machine) => {
    const fallback = machine.name.startsWith(`${opts.runId}-`)
      ? machine.name.slice(opts.runId.length + 1)
      : machine.name;
    const journalMachine = journalMachines.get(machine.name);
    const benchmark = journalMachine?.benchmark ?? fallback;
    const shard: CloudShard = { benchmark, class: "standard", harnesses: [], agentTimeoutMs: 0, judgeTimeoutMs: 0 };
    const base = { benchmark, host: machine.host };
    if (shouldStop()) return { ...base, state: "unknown" as const, detail: "aborted" };
    if (coordinatorStopped && journalMachine?.launch_attempted === false) {
      return { ...base, state: "not_started" as const, detail: "worker launch was never attempted" };
    }

    try {
      let status = await probeUnit(transport, machine);
      if (status.state === "running" && waitMs > 0) {
        try {
          status = { state: "done" as const, ...(await waitForUnit(transport, machine, waitMs, pollMs, sleep, shouldStop, opts.now)) };
        } catch (err) {
          return { ...base, state: "running" as const, detail: err instanceof Error ? err.message : String(err) };
        }
      }
      if (status.state === "running") {
        return { ...base, state: "running" as const, detail: status.detail };
      }
      if (status.state !== "done") {
        return { ...base, state: "unknown" as const, detail: status.detail };
      }
      await fetchShard(transport, machine, shard, opts.resultsDir);
      log(`${benchmark} fetched from ${machine.host}`);
      return { ...base, state: "fetched" as const, ok: status.ok, detail: status.detail };
    } catch (err) {
      return { ...base, state: "unknown" as const, detail: err instanceof Error ? err.message : String(err) };
    }
  }));

  let reportDir: string | undefined;
  if (outcomes.some((outcome) => outcome.state === "fetched")) {
    if (opts.judge === "local") await gradeDeferredResults(opts.resultsDir);
    reportDir = await writeFleetReport(opts.resultsDir);
  }

  let destroyed = false;
  if (opts.destroy && !shouldStop()) {
    const unfinished = outcomes.filter((outcome) => outcome.state !== "fetched" && outcome.state !== "not_started");
    if (unfinished.length > 0) {
      log(`not destroying ${opts.runId}: ${unfinished.length} shard(s) not fetched`);
    } else {
      await opts.provider.destroyRun(opts.runId);
      destroyed = true;
    }
  }

  await writeJsonAtomic(join(opts.resultsDir, "fleet-fetch.json"), {
    schema: FLEET_FETCH_SCHEMA,
    run_id: opts.runId,
    fetched_at: new Date().toISOString(),
    outcomes,
    destroyed,
  });
  return { outcomes, ...(reportDir ? { reportDir } : {}), destroyed };
}

// `systemctl show` cannot distinguish "unit never started" from "unit finished
// and was collected" (`--collect` unloads it). The exit-code marker written by
// the worker script is the tie-breaker for the collected case.
export async function probeUnit(
  transport: FleetTransport,
  machine: CloudMachine,
): Promise<{ state: "pending" | "running" | "done" | "unknown"; ok: boolean; detail: string }> {
  const shown = await transport.exec(machine, SYSTEMCTL_SHOW, 30_000);
  if (shown.exitCode !== 0 || shown.timedOut) {
    const detail = shown.stderr.trim() || shown.stdout.trim() || "ssh probe failed";
    return { state: "unknown", ok: false, detail };
  }
  const status = parseSystemctlShow(shown.stdout);
  if (status.state !== "pending") return status;
  const marker = await transport.exec(machine, `cat ${REMOTE_EXIT_CODE_FILE} 2>/dev/null || true`, 30_000);
  if (marker.exitCode !== 0 || marker.timedOut) {
    return { state: "unknown", ok: false, detail: marker.stderr.trim() || "exit-code probe failed" };
  }
  const code = marker.stdout.trim();
  if (/^\d+$/.test(code)) {
    return { state: "done", ok: code === "0", detail: `${status.detail} exit-code=${code} (unit collected)` };
  }
  return status;
}

async function readFleetJournalMachines(resultsDir: string, runId: string): Promise<{
  machines: Map<string, FleetJournalMachine>;
  coordinatorStopped: boolean;
}> {
  const machines = new Map<string, FleetJournalMachine>();
  let coordinatorStopped = false;
  try {
    const journal = JSON.parse(await readFile(join(resultsDir, "fleet.json"), "utf8")) as FleetJournal;
    if (journal.schema !== FLEET_SCHEMA || journal.run_id !== runId) return { machines, coordinatorStopped };
    for (const machine of journal.machines) machines.set(machine.name, machine);
    if (journal.coordinator_host === hostname() && Number.isInteger(journal.coordinator_pid) && journal.coordinator_pid! > 0) {
      try {
        process.kill(journal.coordinator_pid!, 0);
      } catch (err) {
        coordinatorStopped = (err as NodeJS.ErrnoException).code === "ESRCH";
      }
    }
  } catch {
    // No journal (or unreadable): fall back to droplet-name-derived slugs.
  }
  return { machines, coordinatorStopped };
}
