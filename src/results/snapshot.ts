import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
  compareConsumption,
  consumptionUsage,
  emptyConsumptionTotals,
  mergeConsumptionReports,
  utcHourKey,
  utcWeekKey,
  type ConsumptionBucket,
  type ConsumptionReport,
  type ConsumptionTotals,
  type ConsumptionWindow,
} from "./consumption.js";
import { parsePlanStart, type ConsumptionPlan } from "./plan.js";
import type { PriceRule } from "./pricing.js";
import type { RunArtifact, RunResult } from "./schema.js";
import { loadReportSources } from "./report.js";
import { runArtifactAsResult, writeJsonAtomic } from "./writer.js";

export const CONSUMPTION_SNAPSHOT_SCHEMA = "metabench/consumption-snapshot/v1" as const;

export type SnapshotPhase = "before" | "after";
export type SnapshotBaseline = "week-open" | "previous-period" | "empty";

export interface SnapshotInput {
  plan_sha256?: string;
  result_count: number;
  result_ids: string[];
  results_sha256: string;
}

export interface ConsumptionSnapshot {
  schema: typeof CONSUMPTION_SNAPSHOT_SCHEMA;
  captured_at: string;
  phase: SnapshotPhase;
  window: ConsumptionWindow;
  period: string;
  harness: string;
  timezone: "UTC";
  input: SnapshotInput;
  consumption: ConsumptionReport;
}

export interface RecordedConsumptionSnapshots {
  harness: string;
  period: string;
  baseline: SnapshotBaseline;
  before: ConsumptionSnapshot;
  after: ConsumptionSnapshot;
  beforePath: string;
  afterPath: string;
  consumption: ConsumptionReport;
  delta: ConsumptionReport;
}

export interface RecordedSupportedHarnessSnapshots {
  period: string;
  harnesses: RecordedConsumptionSnapshots[];
  consumption: ConsumptionReport;
  delta: ConsumptionReport;
}

export function parseIsoWeek(raw: string): string | undefined {
  const match = /^(\d{4})-W(\d{2})$/.exec(raw.trim());
  if (!match) return undefined;
  const week = Number(match[2]);
  if (week < 1 || week > 53) return undefined;
  return match[0];
}

export function resolveSnapshotPeriod(input: {
  window: ConsumptionWindow;
  week?: string;
  period?: string;
  now?: Date;
}): { period: string } | { error: string } {
  if (input.week !== undefined && input.window !== "week") {
    return { error: "--week is only valid with --window week" };
  }
  const raw = input.period ?? input.week;
  if (raw !== undefined) {
    if (input.window === "week") {
      const period = parseIsoWeek(raw);
      return period
        ? { period }
        : { error: "--week/--period must be an ISO week like 2026-W25" };
    }
    // Same UTC-instant parsing as --plan-start: a zone-less time is UTC, not host local.
    const instant = parsePlanStart(raw);
    const period = instant ? utcHourKey(instant) : undefined;
    return period ? { period } : { error: "--period must be a UTC hour timestamp" };
  }
  const period = periodKeyFor(input.now ?? new Date(), input.window);
  return period ? { period } : { error: "could not resolve snapshot period" };
}

export async function resolveSnapshotDir(
  explicit: string | undefined,
  roots: string[],
): Promise<string> {
  if (explicit) return resolve(explicit);
  const first = roots[0] ?? process.cwd();
  try {
    const info = await stat(first);
    return join(info.isDirectory() ? first : dirname(first), "snapshots");
  } catch {
    return join(first, "snapshots");
  }
}

export function periodKeyFor(now: Date, window: ConsumptionWindow): string | undefined {
  return window === "week" ? utcWeekKey(now.toISOString()) : utcHourKey(now.toISOString());
}

export function resultSnapshotId(result: RunResult): string {
  return [
    result.run_id,
    String(result.repeat_index),
    result.timestamp,
    result.benchmark.content_sha,
    result.harness.name,
    result.harness.model ?? "",
    result.run_cost.exit_reason,
    String(result.run_cost.tokens_in),
    String(result.run_cost.tokens_out),
    String(result.run_cost.wall_clock_seconds),
  ].join("\0");
}

export function fingerprintInputs(plan: ConsumptionPlan | undefined, results: RunResult[]): SnapshotInput {
  const result_ids = results.map(resultSnapshotId).sort();
  return {
    ...(plan ? { plan_sha256: sha256Json(plan) } : {}),
    result_count: results.length,
    result_ids,
    results_sha256: sha256Text(result_ids.join("\n")),
  };
}

export function emptyConsumptionReport(window: ConsumptionWindow): ConsumptionReport {
  const empty = emptyConsumptionTotals();
  return {
    window,
    timezone: "UTC",
    buckets: [],
    total: { planned: empty, actual: empty, usage: {} },
  };
}

export function parseConsumptionSnapshot(value: unknown): ConsumptionSnapshot | undefined {
  if (!isRecord(value) || value.schema !== CONSUMPTION_SNAPSHOT_SCHEMA) return undefined;
  if (typeof value.captured_at !== "string" || Number.isNaN(new Date(value.captured_at).getTime())) {
    return undefined;
  }
  if (value.phase !== "before" && value.phase !== "after") return undefined;
  if (value.window !== "week" && value.window !== "hour") return undefined;
  if (typeof value.period !== "string" || value.period.length === 0) return undefined;
  if (typeof value.harness !== "string" || value.harness.length === 0) return undefined;
  if (value.timezone !== "UTC") return undefined;
  if (!isRecord(value.input) || !Array.isArray(value.input.result_ids)) return undefined;
  if (typeof value.input.result_count !== "number" || typeof value.input.results_sha256 !== "string") {
    return undefined;
  }
  if (!isRecord(value.consumption) || value.consumption.window !== value.window) return undefined;
  if (!isRecord(value.consumption.total)) return undefined;
  return value as unknown as ConsumptionSnapshot;
}

export async function readSnapshot(path: string): Promise<ConsumptionSnapshot | undefined> {
  try {
    return parseConsumptionSnapshot(JSON.parse(await readFile(path, "utf8")));
  } catch {
    return undefined;
  }
}

export async function writeSnapshot(path: string, snapshot: ConsumptionSnapshot): Promise<void> {
  await writeJsonAtomic(path, snapshot);
}

export function subtractTotals(after: ConsumptionTotals, before: ConsumptionTotals): ConsumptionTotals {
  return {
    repeats: after.repeats - before.repeats,
    tokens_in: after.tokens_in - before.tokens_in,
    tokens_out: after.tokens_out - before.tokens_out,
    cache_read_tokens: after.cache_read_tokens - before.cache_read_tokens,
    cache_creation_tokens: after.cache_creation_tokens - before.cache_creation_tokens,
    wall_clock_seconds: after.wall_clock_seconds - before.wall_clock_seconds,
    tokens_n: after.tokens_n - before.tokens_n,
    cost_usd: after.cost_usd - before.cost_usd,
    cost_usd_n: after.cost_usd_n - before.cost_usd_n,
    computed_cost_usd: after.computed_cost_usd - before.computed_cost_usd,
    computed_cost_usd_n: after.computed_cost_usd_n - before.computed_cost_usd_n,
  };
}

export function deltaConsumption(after: ConsumptionReport, before: ConsumptionReport): ConsumptionReport {
  const keys = new Set([
    ...after.buckets.map((bucket) => bucket.key),
    ...before.buckets.map((bucket) => bucket.key),
  ]);
  const beforeByKey = new Map(before.buckets.map((bucket) => [bucket.key, bucket]));
  const afterByKey = new Map(after.buckets.map((bucket) => [bucket.key, bucket]));
  const buckets: ConsumptionBucket[] = [...keys]
    .sort((a, b) => a.localeCompare(b))
    .map((key) => {
      const planned = afterByKey.get(key)?.planned ?? emptyConsumptionTotals();
      const actual = subtractTotals(
        afterByKey.get(key)?.actual ?? emptyConsumptionTotals(),
        beforeByKey.get(key)?.actual ?? emptyConsumptionTotals(),
      );
      return { key, planned, actual, usage: consumptionUsage(planned, actual) };
    })
    .filter((bucket) => bucket.planned.repeats > 0 || bucket.actual.repeats !== 0);

  const actual = subtractTotals(after.total.actual, before.total.actual);
  return {
    window: after.window,
    timezone: "UTC",
    ...(after.planned_start ? { planned_start: after.planned_start } : {}),
    buckets,
    total: {
      planned: after.total.planned,
      actual,
      usage: consumptionUsage(after.total.planned, actual),
    },
  };
}

export function consumptionHarnessNames(input: {
  supported: string[];
  plan?: ConsumptionPlan;
  results: RunResult[];
}): string[] {
  const names = new Set(input.supported);
  for (const cell of input.plan?.cells ?? []) names.add(cell.harness);
  for (const result of input.results) names.add(result.harness.name);
  return [...names].filter((name) => name.length > 0).sort((a, b) => a.localeCompare(b));
}

export function harnessSnapshotDir(snapshotDir: string, harness: string): string {
  return join(snapshotDir, harnessSegment(harness));
}

export function buildSnapshot(input: {
  phase: SnapshotPhase;
  window: ConsumptionWindow;
  period: string;
  harness: string;
  plan?: ConsumptionPlan;
  results: RunResult[];
  consumption: ConsumptionReport;
  now?: Date;
}): ConsumptionSnapshot {
  const now = input.now ?? new Date();
  return {
    schema: CONSUMPTION_SNAPSHOT_SCHEMA,
    captured_at: now.toISOString(),
    phase: input.phase,
    window: input.window,
    period: input.period,
    harness: input.harness,
    timezone: "UTC",
    input: fingerprintInputs(input.plan, input.results),
    consumption: input.consumption,
  };
}

export async function recordConsumptionSnapshots(input: {
  snapshotDir: string;
  harness: string;
  window: ConsumptionWindow;
  period: string;
  plan?: ConsumptionPlan;
  results: RunResult[];
  priceRules?: PriceRule[];
  now?: Date;
}): Promise<RecordedConsumptionSnapshots> {
  const consumption = compareConsumption({
    window: input.window,
    results: input.results,
    plan: input.plan,
    priceRules: input.priceRules,
    harness: input.harness,
  });
  const root = harnessSnapshotDir(input.snapshotDir, input.harness);
  const windowDir = join(root, periodFolder(input.window));
  const periodDir = join(windowDir, input.period);
  const beforePath = join(periodDir, "before.json");
  const afterPath = join(periodDir, "after.json");
  const existingBefore = await readSnapshot(beforePath);
  let before: ConsumptionSnapshot;
  let baseline: SnapshotBaseline;
  if (existingBefore && existingBefore.window === input.window && existingBefore.harness === input.harness) {
    before = existingBefore;
    baseline = "week-open";
  } else {
    const previousAfter = await latestEarlierAfter(windowDir, input);
    if (previousAfter) {
      before = {
        ...previousAfter,
        phase: "before",
        period: input.period,
        harness: input.harness,
        captured_at: (input.now ?? new Date()).toISOString(),
      };
      baseline = "previous-period";
    } else {
      before = buildSnapshot({
        phase: "before",
        window: input.window,
        period: input.period,
        harness: input.harness,
        plan: undefined,
        results: [],
        consumption: emptyConsumptionReport(input.window),
        now: input.now,
      });
      baseline = "empty";
    }
    await writeSnapshot(beforePath, before);
  }

  const after = buildSnapshot({
    phase: "after",
    window: input.window,
    period: input.period,
    harness: input.harness,
    plan: input.plan,
    results: input.results,
    consumption,
    now: input.now,
  });
  await writeSnapshot(afterPath, after);
  await writeSnapshot(join(root, "latest-before.json"), before);
  await writeSnapshot(join(root, "latest-after.json"), after);

  return {
    harness: input.harness,
    period: input.period,
    baseline,
    before,
    after,
    beforePath,
    afterPath,
    consumption,
    delta: deltaConsumption(consumption, before.consumption),
  };
}

export async function recordSupportedHarnessSnapshots(input: {
  snapshotDir: string;
  window: ConsumptionWindow;
  period: string;
  supported: string[];
  plan?: ConsumptionPlan;
  results: RunResult[];
  priceRules?: PriceRule[];
  now?: Date;
}): Promise<RecordedSupportedHarnessSnapshots> {
  const names = consumptionHarnessNames({
    supported: input.supported,
    plan: input.plan,
    results: input.results,
  });
  const harnesses: RecordedConsumptionSnapshots[] = [];
  for (const harness of names) {
    harnesses.push(await recordConsumptionSnapshots({
      snapshotDir: input.snapshotDir,
      harness,
      window: input.window,
      period: input.period,
      plan: input.plan,
      results: input.results,
      priceRules: input.priceRules,
      now: input.now,
    }));
  }
  return {
    period: input.period,
    harnesses,
    consumption: compareConsumption({
      window: input.window,
      results: input.results,
      plan: input.plan,
      priceRules: input.priceRules,
    }),
    delta: mergeConsumptionReports(input.window, harnesses.map((entry) => entry.delta)),
  };
}

export function mergeSnapshotResults(existing: RunResult[], current: RunResult[]): RunResult[] {
  const seen = new Set<string>();
  const out: RunResult[] = [];
  for (const result of [...current, ...existing]) {
    const key = `${result.run_id}\0${result.repeat_index}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(result);
  }
  return out;
}

export async function recordHarnessConsumptionAfterRun(input: {
  snapshotDir: string;
  harness: string;
  current: RunArtifact | RunResult;
  roots: string[];
  window?: ConsumptionWindow;
  period?: string;
  plan?: ConsumptionPlan;
  priceRules?: PriceRule[];
  now?: Date;
}): Promise<RecordedConsumptionSnapshots> {
  const window = input.window ?? "week";
  const period = input.period ?? periodKeyFor(input.now ?? new Date(), window);
  if (!period) throw new Error("could not resolve snapshot period");
  const current = input.current.schema === "metabench/run/v1"
    ? runArtifactAsResult(input.current)
    : input.current;
  const results = mergeSnapshotResults(await loadReportSources(input.roots), [current]);
  return recordConsumptionSnapshots({
    snapshotDir: input.snapshotDir,
    harness: input.harness,
    window,
    period,
    plan: input.plan,
    results,
    priceRules: input.priceRules,
    now: input.now,
  });
}

// The most recent earlier period's after.json opens this period. Not only the
// immediately previous one: after an idle week that one does not exist, and an
// empty baseline would count all past spend again as this period's usage.
// Period keys (ISO weeks, UTC hour instants) sort lexically.
async function latestEarlierAfter(
  windowDir: string,
  input: { window: ConsumptionWindow; period: string; harness: string },
): Promise<ConsumptionSnapshot | undefined> {
  let periods: string[];
  try {
    periods = await readdir(windowDir);
  } catch {
    return undefined;
  }
  for (const period of periods.filter((p) => p < input.period).sort().reverse()) {
    const after = await readSnapshot(join(windowDir, period, "after.json"));
    if (after && after.window === input.window && after.harness === input.harness) return after;
  }
  return undefined;
}

function periodFolder(window: ConsumptionWindow): string {
  return window === "week" ? "weekly" : "hourly";
}

export function harnessSegment(name: string): string {
  const trimmed = name.trim();
  if (
    !trimmed
    || trimmed === "."
    || trimmed === ".."
    || trimmed.includes("/")
    || trimmed.includes("\\")
    || trimmed.includes("\0")
  ) {
    return sha256Text(name).slice(0, 16);
  }
  return trimmed;
}

function sha256Text(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function sha256Json(value: unknown): string {
  return sha256Text(JSON.stringify(value));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
