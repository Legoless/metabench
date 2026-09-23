import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { isScoredExitReason } from "./aggregate.js";
import type { RunResult } from "./schema.js";
import { writeJsonAtomic } from "./writer.js";

export const PLAN_SCHEMA = "metabench/plan/v1" as const;

export type PlanRateSource = "history" | "override" | "none";

// Per-repeat means. Token fields are written together or omitted together.
// cost_usd is the harness-reported dollar figure when history had one; comparable
// USD is priced at read time from the tokens and is not stored here.
export interface PlanCellRate {
  tokens_in?: number;
  tokens_out?: number;
  cache_read_tokens?: number;
  cache_creation_tokens?: number;
  wall_clock_seconds?: number;
  cost_usd?: number;
}

export interface PlanCell {
  harness: string;
  benchmark: string;
  model?: string;
  content_sha?: string;
  repeats: number;
  rate_source: PlanRateSource;
  rate?: PlanCellRate;
}

export interface ConsumptionPlan {
  schema: typeof PLAN_SCHEMA;
  generated_at: string;
  planned_start: string;
  timezone: "UTC";
  cells: PlanCell[];
}

export interface PlanDraftCell {
  harness: string;
  benchmark: string;
  model?: string;
  content_sha?: string;
  repeats: number;
}

// A UTC instant. JS reads a zone-less date-time ("2026-06-15T10:00") as host
// local time, so pin it to UTC explicitly.
export function parsePlanStart(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const date = new Date(/[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(trimmed) ? `${trimmed}Z` : trimmed);
  if (Number.isNaN(date.getTime())) return undefined;
  return date.toISOString();
}

export function parseConsumptionPlan(value: unknown): ConsumptionPlan | undefined {
  if (!isRecord(value) || value.schema !== PLAN_SCHEMA) return undefined;
  if (typeof value.generated_at !== "string" || !parsePlanStart(value.generated_at)) return undefined;
  if (typeof value.planned_start !== "string" || !parsePlanStart(value.planned_start)) return undefined;
  if (value.timezone !== "UTC") return undefined;
  if (!Array.isArray(value.cells)) return undefined;
  const cells: PlanCell[] = [];
  for (const raw of value.cells) {
    const cell = parsePlanCell(raw);
    if (!cell) return undefined;
    cells.push(cell);
  }
  return {
    schema: PLAN_SCHEMA,
    generated_at: parsePlanStart(value.generated_at)!,
    planned_start: parsePlanStart(value.planned_start)!,
    timezone: "UTC",
    cells,
  };
}

export async function readPlan(path: string): Promise<ConsumptionPlan | undefined> {
  try {
    return parseConsumptionPlan(JSON.parse(await readFile(path, "utf8")));
  } catch {
    return undefined;
  }
}

export async function writePlan(outDir: string, plan: ConsumptionPlan): Promise<void> {
  await writeJsonAtomic(join(outDir, "plan.json"), plan);
}

export function buildConsumptionPlan(input: {
  cells: PlanDraftCell[];
  history?: RunResult[];
  plannedStart?: string;
  now?: Date;
}): ConsumptionPlan {
  const now = input.now ?? new Date();
  const plannedStart = input.plannedStart ?? now.toISOString();
  if (!parsePlanStart(plannedStart)) {
    throw new Error(`planned_start is not a valid ISO timestamp: ${plannedStart}`);
  }
  const rates = historicalRates(input.history ?? []);
  return {
    schema: PLAN_SCHEMA,
    generated_at: now.toISOString(),
    planned_start: parsePlanStart(plannedStart)!,
    timezone: "UTC",
    cells: input.cells.map((cell) => attachHistoricalRate(cell, rates)),
  };
}

export function historicalRates(results: RunResult[]): Map<string, PlanCellRate> {
  const groups = new Map<string, RunResult[]>();
  for (const result of results) {
    if (!isScoredExitReason(result.run_cost.exit_reason)) continue;
    const key = rateKey(result.harness.name, `${result.benchmark.suite}/${result.benchmark.task}`, result.harness.model);
    const group = groups.get(key) ?? [];
    group.push(result);
    groups.set(key, group);
  }
  const out = new Map<string, PlanCellRate>();
  for (const [key, runs] of groups) {
    const rate = rateFromRuns(runs);
    if (rate) out.set(key, rate);
  }
  return out;
}

export function rateKey(harness: string, benchmark: string, model?: string): string {
  return JSON.stringify([harness, benchmark, model ?? ""]);
}

function attachHistoricalRate(cell: PlanDraftCell, rates: Map<string, PlanCellRate>): PlanCell {
  const rate = lookupRate(cell, rates);
  return {
    harness: cell.harness,
    benchmark: cell.benchmark,
    ...(cell.model ? { model: cell.model } : {}),
    ...(cell.content_sha ? { content_sha: cell.content_sha } : {}),
    repeats: cell.repeats,
    rate_source: rate ? "history" : "none",
    ...(rate ? { rate } : {}),
  };
}

function lookupRate(cell: PlanDraftCell, rates: Map<string, PlanCellRate>): PlanCellRate | undefined {
  const exact = rates.get(rateKey(cell.harness, cell.benchmark, cell.model));
  if (exact) return exact;
  if (cell.model) return undefined;
  const matches = [...rates.entries()]
    .filter(([key]) => {
      const [harness, benchmark] = JSON.parse(key) as [string, string, string];
      return harness === cell.harness && benchmark === cell.benchmark;
    })
    .map(([, rate]) => rate);
  if (matches.length === 0) return undefined;
  if (matches.length === 1) return matches[0];
  return averageRates(matches);
}

function rateFromRuns(runs: RunResult[]): PlanCellRate | undefined {
  const wall = mean(runs.map((run) => run.run_cost.wall_clock_seconds));
  const complete = runs.filter((run) => run.run_cost.usage_complete !== false);
  const priced = runs.filter((run) => run.run_cost.cost_usd_available !== false);
  const rate: PlanCellRate = {};
  if (wall !== undefined) rate.wall_clock_seconds = wall;
  if (complete.length > 0) {
    rate.tokens_in = mean(complete.map((run) => run.run_cost.tokens_in));
    rate.tokens_out = mean(complete.map((run) => run.run_cost.tokens_out));
    rate.cache_read_tokens = mean(complete.map((run) => run.run_cost.cache_read_tokens));
    rate.cache_creation_tokens = mean(complete.map((run) => run.run_cost.cache_creation_tokens));
  }
  if (priced.length > 0) rate.cost_usd = mean(priced.map((run) => run.run_cost.cost_usd));
  return Object.keys(rate).length > 0 ? rate : undefined;
}

function averageRates(rates: PlanCellRate[]): PlanCellRate {
  const out: PlanCellRate = {};
  const wall = mean(rates.map((rate) => rate.wall_clock_seconds).filter(isFiniteNumber));
  if (wall !== undefined) out.wall_clock_seconds = wall;
  const withTokens = rates.filter((rate) => hasTokenRate(rate));
  if (withTokens.length > 0) {
    out.tokens_in = mean(withTokens.map((rate) => rate.tokens_in!));
    out.tokens_out = mean(withTokens.map((rate) => rate.tokens_out!));
    out.cache_read_tokens = mean(withTokens.map((rate) => rate.cache_read_tokens!));
    out.cache_creation_tokens = mean(withTokens.map((rate) => rate.cache_creation_tokens!));
  }
  const priced = rates.map((rate) => rate.cost_usd).filter(isFiniteNumber);
  if (priced.length > 0) out.cost_usd = mean(priced);
  return out;
}

export function hasTokenRate(rate: PlanCellRate | undefined): rate is PlanCellRate & {
  tokens_in: number;
  tokens_out: number;
  cache_read_tokens: number;
  cache_creation_tokens: number;
} {
  return (
    rate !== undefined &&
    isFiniteNumber(rate.tokens_in) &&
    isFiniteNumber(rate.tokens_out) &&
    isFiniteNumber(rate.cache_read_tokens) &&
    isFiniteNumber(rate.cache_creation_tokens)
  );
}

function parsePlanCell(value: unknown): PlanCell | undefined {
  if (!isRecord(value)) return undefined;
  if (typeof value.harness !== "string" || value.harness.length === 0) return undefined;
  if (typeof value.benchmark !== "string" || value.benchmark.length === 0) return undefined;
  if (!Number.isInteger(value.repeats) || (value.repeats as number) < 1 || (value.repeats as number) > 100) {
    return undefined;
  }
  if (value.rate_source !== "history" && value.rate_source !== "override" && value.rate_source !== "none") {
    return undefined;
  }
  if (value.model !== undefined && (typeof value.model !== "string" || value.model.length === 0)) return undefined;
  if (value.content_sha !== undefined && (typeof value.content_sha !== "string" || value.content_sha.length === 0)) {
    return undefined;
  }
  const rate = value.rate === undefined ? undefined : parsePlanCellRate(value.rate);
  if (value.rate !== undefined && !rate) return undefined;
  return {
    harness: value.harness,
    benchmark: value.benchmark,
    ...(typeof value.model === "string" ? { model: value.model } : {}),
    ...(typeof value.content_sha === "string" ? { content_sha: value.content_sha } : {}),
    repeats: value.repeats as number,
    rate_source: value.rate_source,
    ...(rate ? { rate } : {}),
  };
}

function parsePlanCellRate(value: unknown): PlanCellRate | undefined {
  if (!isRecord(value)) return undefined;
  const rate: PlanCellRate = {};
  for (const key of [
    "tokens_in",
    "tokens_out",
    "cache_read_tokens",
    "cache_creation_tokens",
    "wall_clock_seconds",
    "cost_usd",
  ] as const) {
    if (value[key] === undefined) continue;
    if (!isFiniteNumber(value[key]) || (value[key] as number) < 0) return undefined;
    rate[key] = value[key] as number;
  }
  return Object.keys(rate).length > 0 ? rate : undefined;
}

function mean(values: Array<number | undefined>): number | undefined {
  const finite = values.filter(isFiniteNumber);
  if (finite.length === 0) return undefined;
  return finite.reduce((sum, value) => sum + value, 0) / finite.length;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
