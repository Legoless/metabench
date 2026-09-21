import { computedRepeatCost, isScoredExitReason } from "./aggregate.js";
import { computedCostFor, type PriceRule } from "./pricing.js";
import { hasTokenRate, type ConsumptionPlan, type PlanCell } from "./plan.js";
import type { RunResult } from "./schema.js";

export type ConsumptionWindow = "hour" | "week";

export interface ConsumptionTotals {
  repeats: number;
  tokens_in: number;
  tokens_out: number;
  cache_read_tokens: number;
  cache_creation_tokens: number;
  wall_clock_seconds: number;
  tokens_n: number;
  cost_usd: number;
  cost_usd_n: number;
  computed_cost_usd: number;
  computed_cost_usd_n: number;
}

// actual / planned as a 0.0–1.0+ fraction. Absent when the planned side is
// unavailable — that is not a 0% reading. Over-plan is allowed to exceed 1.
export interface ConsumptionUsage {
  tokens?: number;
  cost?: number;
  wall?: number;
  repeats?: number;
}

export interface ConsumptionBucket {
  key: string;
  planned: ConsumptionTotals;
  actual: ConsumptionTotals;
  usage: ConsumptionUsage;
}

export interface ConsumptionReport {
  window: ConsumptionWindow;
  timezone: "UTC";
  planned_start?: string;
  buckets: ConsumptionBucket[];
  total: {
    planned: ConsumptionTotals;
    actual: ConsumptionTotals;
    usage: ConsumptionUsage;
  };
}

export function parseConsumptionWindow(raw: unknown): ConsumptionWindow | undefined {
  const value = String(raw ?? "").trim();
  return value === "week" || value === "hour" ? value : undefined;
}

export function emptyConsumptionTotals(): ConsumptionTotals {
  return {
    repeats: 0,
    tokens_in: 0,
    tokens_out: 0,
    cache_read_tokens: 0,
    cache_creation_tokens: 0,
    wall_clock_seconds: 0,
    tokens_n: 0,
    cost_usd: 0,
    cost_usd_n: 0,
    computed_cost_usd: 0,
    computed_cost_usd_n: 0,
  };
}

export function utcHourKey(iso: string): string | undefined {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return undefined;
  return `${date.toISOString().slice(0, 13)}:00:00.000Z`;
}

export function utcWeekKey(iso: string): string | undefined {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return undefined;
  const day = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const dow = day.getUTCDay() || 7;
  day.setUTCDate(day.getUTCDate() + 4 - dow);
  const isoYear = day.getUTCFullYear();
  const yearStart = new Date(Date.UTC(isoYear, 0, 1));
  const week = Math.ceil(((day.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
  return `${isoYear}-W${String(week).padStart(2, "0")}`;
}

export function previousUtcHourKey(period: string): string | undefined {
  const date = new Date(period);
  if (Number.isNaN(date.getTime())) return undefined;
  date.setUTCHours(date.getUTCHours() - 1);
  return utcHourKey(date.toISOString());
}

export function previousUtcWeekKey(period: string): string | undefined {
  const match = /^(\d{4})-W(\d{2})$/.exec(period.trim());
  if (!match) return undefined;
  const year = Number(match[1]);
  const week = Number(match[2]);
  if (week < 1 || week > 53) return undefined;
  const jan4 = new Date(Date.UTC(year, 0, 4));
  const jan4Dow = jan4.getUTCDay() || 7;
  const thursday = new Date(jan4);
  thursday.setUTCDate(jan4.getUTCDate() + 4 - jan4Dow + (week - 2) * 7);
  return utcWeekKey(thursday.toISOString());
}

export function consumptionBucketKey(iso: string, window: ConsumptionWindow): string | undefined {
  return window === "hour" ? utcHourKey(iso) : utcWeekKey(iso);
}

export function compareConsumption(input: {
  window: ConsumptionWindow;
  results: RunResult[];
  plan?: ConsumptionPlan;
  priceRules?: PriceRule[];
  harness?: string;
}): ConsumptionReport {
  const rules = input.priceRules ?? [];
  const planned = emptyConsumptionTotals();
  const actual = emptyConsumptionTotals();
  const buckets = new Map<string, ConsumptionBucket>();

  const ensure = (key: string): ConsumptionBucket => {
    const existing = buckets.get(key);
    if (existing) return existing;
    const created: ConsumptionBucket = {
      key,
      planned: emptyConsumptionTotals(),
      actual: emptyConsumptionTotals(),
      usage: {},
    };
    buckets.set(key, created);
    return created;
  };

  if (input.plan) {
    let cursor = new Date(input.plan.planned_start).getTime();
    if (Number.isNaN(cursor)) cursor = Date.parse("1970-01-01T00:00:00.000Z");
    for (const cell of input.plan.cells) {
      if (!input.harness || cell.harness === input.harness) {
        addPlannedCell(planned, cell, rules);
        const key = consumptionBucketKey(new Date(cursor).toISOString(), input.window);
        if (key) addPlannedCell(ensure(key).planned, cell, rules);
      }
      const durationMs = Math.round((cell.rate?.wall_clock_seconds ?? 0) * cell.repeats * 1000);
      cursor += durationMs;
    }
  }

  for (const result of input.results) {
    if (input.harness && result.harness.name !== input.harness) continue;
    if (!isScoredExitReason(result.run_cost.exit_reason)) continue;
    addActualRepeat(actual, result, rules);
    const key = consumptionBucketKey(result.timestamp, input.window);
    if (key) addActualRepeat(ensure(key).actual, result, rules);
  }

  const ordered = [...buckets.values()]
    .filter((bucket) => bucket.planned.repeats > 0 || bucket.actual.repeats > 0)
    .sort((a, b) => a.key.localeCompare(b.key))
    .map((bucket) => ({
      ...bucket,
      usage: consumptionUsage(bucket.planned, bucket.actual),
    }));

  return {
    window: input.window,
    timezone: "UTC",
    ...(input.plan ? { planned_start: input.plan.planned_start } : {}),
    buckets: ordered,
    total: { planned, actual, usage: consumptionUsage(planned, actual) },
  };
}

export function consumptionUsage(
  planned: ConsumptionTotals,
  actual: ConsumptionTotals,
): ConsumptionUsage {
  const usage: ConsumptionUsage = {};
  const tokens = usageRatio(tokenTotal(actual), tokenTotal(planned), planned.tokens_n > 0);
  const cost = planned.computed_cost_usd_n > 0
    ? usageRatio(actual.computed_cost_usd, planned.computed_cost_usd, true)
    : usageRatio(actual.cost_usd, planned.cost_usd, planned.cost_usd_n > 0);
  const wall = usageRatio(
    actual.wall_clock_seconds,
    planned.wall_clock_seconds,
    planned.repeats > 0 && planned.wall_clock_seconds > 0,
  );
  const repeats = usageRatio(actual.repeats, planned.repeats, planned.repeats > 0);
  if (tokens !== undefined) usage.tokens = tokens;
  if (cost !== undefined) usage.cost = cost;
  if (wall !== undefined) usage.wall = wall;
  if (repeats !== undefined) usage.repeats = repeats;
  return usage;
}

export function preferredUsage(usage: ConsumptionUsage): number | undefined {
  return usage.cost ?? usage.tokens ?? usage.wall ?? usage.repeats;
}

function tokenTotal(totals: ConsumptionTotals): number {
  return totals.tokens_in + totals.tokens_out + totals.cache_read_tokens + totals.cache_creation_tokens;
}

function usageRatio(actual: number, planned: number, plannedAvailable: boolean): number | undefined {
  if (!plannedAvailable || planned === 0) return undefined;
  return actual / planned;
}

export function addConsumptionTotals(target: ConsumptionTotals, source: ConsumptionTotals): void {
  target.repeats += source.repeats;
  target.tokens_in += source.tokens_in;
  target.tokens_out += source.tokens_out;
  target.cache_read_tokens += source.cache_read_tokens;
  target.cache_creation_tokens += source.cache_creation_tokens;
  target.wall_clock_seconds += source.wall_clock_seconds;
  target.tokens_n += source.tokens_n;
  target.cost_usd += source.cost_usd;
  target.cost_usd_n += source.cost_usd_n;
  target.computed_cost_usd += source.computed_cost_usd;
  target.computed_cost_usd_n += source.computed_cost_usd_n;
}

export function mergeConsumptionReports(
  window: ConsumptionWindow,
  reports: ConsumptionReport[],
): ConsumptionReport {
  const planned = emptyConsumptionTotals();
  const actual = emptyConsumptionTotals();
  const buckets = new Map<string, { planned: ConsumptionTotals; actual: ConsumptionTotals }>();
  let plannedStart: string | undefined;
  for (const report of reports) {
    if (!plannedStart && report.planned_start) plannedStart = report.planned_start;
    addConsumptionTotals(planned, report.total.planned);
    addConsumptionTotals(actual, report.total.actual);
    for (const bucket of report.buckets) {
      const existing = buckets.get(bucket.key) ?? {
        planned: emptyConsumptionTotals(),
        actual: emptyConsumptionTotals(),
      };
      addConsumptionTotals(existing.planned, bucket.planned);
      addConsumptionTotals(existing.actual, bucket.actual);
      buckets.set(bucket.key, existing);
    }
  }
  return {
    window,
    timezone: "UTC",
    ...(plannedStart ? { planned_start: plannedStart } : {}),
    buckets: [...buckets.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, totals]) => ({
        key,
        planned: totals.planned,
        actual: totals.actual,
        usage: consumptionUsage(totals.planned, totals.actual),
      }))
      .filter((bucket) => bucket.planned.repeats > 0 || bucket.actual.repeats !== 0),
    total: { planned, actual, usage: consumptionUsage(planned, actual) },
  };
}

export function addPlannedCell(
  totals: ConsumptionTotals,
  cell: PlanCell,
  rules: PriceRule[],
): void {
  totals.repeats += cell.repeats;
  const rate = cell.rate;
  if (!rate) return;
  if (rate.wall_clock_seconds !== undefined) {
    totals.wall_clock_seconds += rate.wall_clock_seconds * cell.repeats;
  }
  if (hasTokenRate(rate)) {
    totals.tokens_n += cell.repeats;
    totals.tokens_in += rate.tokens_in * cell.repeats;
    totals.tokens_out += rate.tokens_out * cell.repeats;
    totals.cache_read_tokens += rate.cache_read_tokens * cell.repeats;
    totals.cache_creation_tokens += rate.cache_creation_tokens * cell.repeats;
    const computed = computedCostFor(cell.model, {
      tokens_in: rate.tokens_in,
      tokens_out: rate.tokens_out,
      cache_read_tokens: rate.cache_read_tokens,
      cache_creation_tokens: rate.cache_creation_tokens,
    }, rules);
    if (computed !== undefined) {
      totals.computed_cost_usd_n += cell.repeats;
      totals.computed_cost_usd += computed * cell.repeats;
    }
  }
  if (rate.cost_usd !== undefined) {
    totals.cost_usd_n += cell.repeats;
    totals.cost_usd += rate.cost_usd * cell.repeats;
  }
}

export function addActualRepeat(
  totals: ConsumptionTotals,
  result: RunResult,
  rules: PriceRule[],
): void {
  totals.repeats += 1;
  totals.wall_clock_seconds += result.run_cost.wall_clock_seconds;
  if (result.run_cost.usage_complete !== false) {
    totals.tokens_n += 1;
    totals.tokens_in += result.run_cost.tokens_in;
    totals.tokens_out += result.run_cost.tokens_out;
    totals.cache_read_tokens += result.run_cost.cache_read_tokens;
    totals.cache_creation_tokens += result.run_cost.cache_creation_tokens;
    const computed = computedRepeatCost(result, rules);
    if (computed !== undefined) {
      totals.computed_cost_usd_n += 1;
      totals.computed_cost_usd += computed;
    }
  }
  if (result.run_cost.cost_usd_available !== false) {
    totals.cost_usd_n += 1;
    totals.cost_usd += result.run_cost.cost_usd;
  }
}
