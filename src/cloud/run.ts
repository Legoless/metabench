import { mkdir, writeFile } from "node:fs/promises";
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
}

export interface FleetJournal {
  schema: typeof FLEET_SCHEMA;
  run_id: string;
  provider: string;
  created_at: string;
  ssh_cidr: string;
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
  // cloud grades on the VM. local fetches harness output and grades here.
  judge?: "cloud" | "local";
  transport?: FleetTransport;
  knownHostsFile?: string;
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
  log?: (message: string) => void;
  shouldStop?: () => boolean;
  now?: () => Date;
}

export interface RunFleetResult {
  outcomes: ShardOutcome[];
  reportDir?: string;
}

const REMOTE_APP = "/var/metabench/app";
const REMOTE_RESULTS = "/var/metabench/results";

export async function runFleet(opts: RunFleetOptions): Promise<RunFleetResult> {
  const log = opts.log ?? (() => {});
  const sleep = opts.sleep ?? ((ms: number) => new Promise((resolveWait) => setTimeout(resolveWait, ms)));
  const shouldStop = opts.shouldStop ?? (() => false);
  const transport = opts.transport ?? createSshTransport(opts.knownHostsFile ?? join(opts.resultsDir, "known_hosts"));
  const pollMs = opts.pollMs ?? 15_000;
  const machines: FleetJournalMachine[] = [];
  let journalChain = Promise.resolve();
  const outcomes: ShardOutcome[] = [];
  let opened = false;
  let cleanupError: unknown;
  let result: RunFleetResult | undefined;
  let failure: unknown;

  const remember = (machine: CloudMachine, shard: CloudShard): Promise<void> => {
    journalChain = journalChain.then(async () => {
      machines.push({
        id: machine.id,
        name: machine.name,
        host: machine.host,
        benchmark: shard.benchmark,
        harnesses: shard.harnesses,
        class: shard.class,
        size: opts.sizeOf(shard),
      });
      const journal: FleetJournal = {
        schema: FLEET_SCHEMA,
        run_id: opts.runId,
        provider: opts.provider.name,
        created_at: (opts.now ?? (() => new Date()))().toISOString(),
        ssh_cidr: opts.sshCidr,
        machines,
      };
      await writeJsonAtomic(join(opts.resultsDir, "fleet.json"), journal);
    });
    return journalChain;
  };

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
      try {
        if (shouldStop()) throw new CloudRunAborted();
        await prepareMachine(transport, machine, shard, opts, sleep);
        log(`${shard.benchmark} started`);
        const status = await waitForUnit(transport, machine, fleetDeadlineMs({
          repeats: opts.repeats,
          harnessCount: shard.harnesses.length,
          agentTimeoutMs: shard.agentTimeoutMs,
          judgeTimeoutMs: opts.judge === "local" ? 0 : shard.judgeTimeoutMs,
        }), pollMs, sleep, shouldStop);
        await fetchShard(transport, machine, shard, opts.resultsDir);
        log(`${shard.benchmark} ${status.ok ? "finished" : "failed"} (${status.detail})`);
        return {
          benchmark: shard.benchmark,
          host: machine.host,
          ok: status.ok,
          ...(status.ok ? {} : { error: status.detail }),
        } satisfies ShardOutcome;
      } catch (err) {
        if (!(err instanceof CloudRunAborted)) {
          await fetchShard(transport, machine, shard, opts.resultsDir).catch(() => {});
        }
        return {
          benchmark: shard.benchmark,
          host: machine.host,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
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
    if (opened) {
      try {
        await opts.provider.destroyRun(opts.runId);
      } catch (err) {
        cleanupError = err;
      }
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
): Promise<void> {
  await waitForSsh(transport, machine, opts.shouldStop ?? (() => false), sleep);
  const init = await transport.exec(machine, "cloud-init status --wait", 20 * 60_000);
  if (init.exitCode !== 0 || init.timedOut) {
    const detail = init.stderr.trim() || init.stdout.trim();
    throw new Error(`cloud-init failed on ${machine.host}${detail ? `: ${detail}` : ""}`);
  }
  await transport.syncRepo(machine, opts.repoDir, REMOTE_APP);
  if (opts.envFile) {
    await transport.putFile(machine, opts.envFile, `${REMOTE_APP}/.env`);
  }
  const started = await transport.exec(machine, remoteWorkerCommand({
    benchmark: shard.benchmark,
    harnesses: shard.harnesses,
    repeats: opts.repeats,
    ...(opts.model ? { model: opts.model } : {}),
    ...(opts.judge === "local" ? { skipJudge: true } : {}),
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
): Promise<{ ok: boolean; detail: string }> {
  const started = Date.now();
  let last = "unit has not reported yet";
  while (Date.now() - started < deadlineMs) {
    if (shouldStop()) throw new CloudRunAborted();
    const shown = await transport.exec(machine, SYSTEMCTL_SHOW, 30_000);
    if (shown.exitCode === 0 && !shown.timedOut) {
      const status = parseSystemctlShow(shown.stdout);
      last = status.detail;
      if (status.state === "done") return status;
    }
    await sleep(pollMs);
  }
  throw new Error(`timed out waiting for ${machine.name}: ${last}`);
}

async function fetchShard(
  transport: FleetTransport,
  machine: CloudMachine,
  shard: CloudShard,
  resultsDir: string,
): Promise<void> {
  const local = join(resultsDir, shard.benchmark);
  await mkdir(local, { recursive: true });
  await transport.fetchDir(machine, REMOTE_RESULTS, local);
  const log = await transport.exec(machine, "journalctl -u metabench --no-pager -o cat", 60_000);
  if (log.stdout) await writeFile(join(local, "runner.log"), log.stdout, "utf8");
}

async function writeFleetReport(resultsDir: string): Promise<string | undefined> {
  const results = await loadReportSources([resultsDir]);
  if (results.length === 0) return undefined;
  const reportDir = join(resultsDir, "report");
  await writeReport(reportDir, buildReport(results));
  return reportDir;
}
