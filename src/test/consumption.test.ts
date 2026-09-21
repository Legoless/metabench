import { test } from "node:test";
import assert from "node:assert/strict";
import {
  compareConsumption,
  consumptionUsage,
  emptyConsumptionTotals,
  previousUtcHourKey,
  previousUtcWeekKey,
  utcHourKey,
  utcWeekKey,
} from "../results/consumption.js";
import type { ConsumptionPlan } from "../results/plan.js";
import type { PriceRule } from "../results/pricing.js";
import type { RunResult } from "../results/schema.js";

const prices: PriceRule[] = [
  { match: "claude-opus-5", price: { input: 5, output: 25 } },
];

interface RunOverrides {
  timestamp?: string;
  tokens_in?: number;
  tokens_out?: number;
  wall_clock_seconds?: number;
  cost_usd?: number;
  cost_usd_available?: boolean;
  usage_complete?: boolean;
  exit_reason?: string;
  model?: string;
}

function makeRun(overrides: RunOverrides = {}): RunResult {
  return {
    schema: "metabench/result/v1",
    run_id: "run-1",
    repeat_index: 0,
    timestamp: overrides.timestamp ?? "2026-06-15T10:30:00.000Z",
    metabench: { version: "0.1.0" },
    host: { os: "linux", arch: "arm64", cpu: "test", cores: 8 },
    benchmark: {
      suite: "examples",
      task: "sha256-node",
      instruction: "default",
      manifest_sha: "0".repeat(64),
      content_sha: "1".repeat(64),
    },
    harness: { name: "claude-code", version: "1.0.0", model: overrides.model ?? "claude-opus-5" },
    execution: { isolated: true },
    run_cost: {
      wall_clock_seconds: overrides.wall_clock_seconds ?? 60,
      adapter_reported_wall_clock_seconds: 55,
      tokens_in: overrides.tokens_in ?? 1_000_000,
      tokens_out: overrides.tokens_out ?? 200_000,
      cache_read_tokens: 0,
      cache_creation_tokens: 0,
      cost_usd: overrides.cost_usd ?? 2,
      ...(overrides.cost_usd_available === false ? { cost_usd_available: false } : {}),
      ...(overrides.usage_complete === false ? { usage_complete: false } : {}),
      exit_reason: overrides.exit_reason ?? "success",
    },
    agent_claim: {
      contract_present: true,
      contract_valid: true,
      success: true,
      errors: [],
      outputs: [],
      files_unverified: [],
    },
    correctness: { completion: 1, missing_required_files: [] },
    artifacts: { judge: "judge.json" },
  };
}

function makePlan(cells: ConsumptionPlan["cells"], start = "2026-06-15T10:00:00.000Z"): ConsumptionPlan {
  return {
    schema: "metabench/plan/v1",
    generated_at: "2026-06-15T09:00:00.000Z",
    planned_start: start,
    timezone: "UTC",
    cells,
  };
}

test("UTC hour and ISO week keys", () => {
  assert.equal(utcHourKey("2026-06-15T10:32:11.123Z"), "2026-06-15T10:00:00.000Z");
  assert.equal(utcWeekKey("2026-01-01T00:00:00.000Z"), "2026-W01");
  assert.equal(utcWeekKey("2025-12-29T12:00:00.000Z"), "2026-W01");
  assert.equal(utcWeekKey("2026-12-31T00:00:00.000Z"), "2026-W53");
  assert.equal(utcHourKey("not-a-date"), undefined);
  assert.equal(previousUtcWeekKey("2026-W25"), "2026-W24");
  assert.equal(previousUtcWeekKey("2026-W01"), "2025-W52");
  assert.equal(previousUtcWeekKey("2016-W01"), "2015-W53");
  assert.equal(previousUtcHourKey("2026-06-15T00:00:00.000Z"), "2026-06-14T23:00:00.000Z");
  assert.equal(previousUtcWeekKey("nope"), undefined);
});

test("actual buckets exclude unscored repeats and incomplete tokens", () => {
  const report = compareConsumption({
    window: "hour",
    priceRules: prices,
    results: [
      makeRun({ timestamp: "2026-06-15T10:10:00.000Z" }),
      makeRun({ timestamp: "2026-06-15T10:40:00.000Z", usage_complete: false, tokens_in: 0, tokens_out: 0, cost_usd: 0.25 }),
      makeRun({ timestamp: "2026-06-15T11:10:00.000Z", exit_reason: "infra_error", tokens_in: 0, tokens_out: 0, cost_usd: 0 }),
      makeRun({ timestamp: "2026-06-15T11:20:00.000Z", exit_reason: "model_refusal", tokens_in: 0, tokens_out: 0, cost_usd: 0 }),
    ],
  });

  assert.equal(report.total.actual.repeats, 2);
  assert.equal(report.total.actual.tokens_n, 1);
  assert.equal(report.total.actual.tokens_in, 1_000_000);
  assert.equal(report.total.actual.cost_usd_n, 2);
  assert.equal(report.total.actual.cost_usd, 2.25);
  assert.equal(report.total.actual.computed_cost_usd_n, 1);
  assert.ok(Math.abs(report.total.actual.computed_cost_usd - 10) < 1e-12);
  assert.deepEqual(report.buckets.map((bucket) => bucket.key), [
    "2026-06-15T10:00:00.000Z",
  ]);
  assert.equal(report.buckets[0]!.actual.repeats, 2);
});

test("planned capacity stacks wall-clock across hourly buckets", () => {
  const plan = makePlan([
    {
      harness: "claude-code",
      benchmark: "examples/sha256-node",
      model: "claude-opus-5",
      repeats: 1,
      rate_source: "history",
      rate: { tokens_in: 1_000_000, tokens_out: 0, cache_read_tokens: 0, cache_creation_tokens: 0, wall_clock_seconds: 3600 },
    },
    {
      harness: "claude-code",
      benchmark: "examples/sha256-python",
      model: "claude-opus-5",
      repeats: 1,
      rate_source: "history",
      rate: { tokens_in: 500_000, tokens_out: 0, cache_read_tokens: 0, cache_creation_tokens: 0, wall_clock_seconds: 60 },
    },
  ]);

  const report = compareConsumption({
    window: "hour",
    plan,
    results: [makeRun({ timestamp: "2026-06-15T11:05:00.000Z", tokens_in: 400_000, tokens_out: 0 })],
    priceRules: prices,
  });

  assert.equal(report.buckets.length, 2);
  assert.equal(report.buckets[0]!.key, "2026-06-15T10:00:00.000Z");
  assert.equal(report.buckets[0]!.planned.tokens_in, 1_000_000);
  assert.equal(report.buckets[0]!.actual.repeats, 0);
  assert.equal(report.buckets[1]!.key, "2026-06-15T11:00:00.000Z");
  assert.equal(report.buckets[1]!.planned.tokens_in, 500_000);
  assert.equal(report.buckets[1]!.actual.tokens_in, 400_000);
  assert.equal(report.total.planned.tokens_in, 1_500_000);
  assert.equal(report.total.actual.tokens_in, 400_000);
  assert.equal(report.buckets[0]!.usage.tokens, 0);
  assert.ok(Math.abs((report.buckets[1]!.usage.tokens ?? 0) - 0.8) < 1e-12);
  assert.ok(Math.abs((report.total.usage.tokens ?? 0) - 400_000 / 1_500_000) < 1e-12);
  assert.ok(Math.abs((report.total.usage.repeats ?? 0) - 0.5) < 1e-12);
});

test("weekly buckets fold hours into the ISO week and unknown planned rates stay n=0", () => {
  const plan = makePlan([
    {
      harness: "codex",
      benchmark: "examples/sha256-node",
      repeats: 3,
      rate_source: "none",
    },
  ], "2026-06-17T08:00:00.000Z");

  const report = compareConsumption({
    window: "week",
    plan,
    results: [
      makeRun({ timestamp: "2026-06-15T10:00:00.000Z" }),
      makeRun({ timestamp: "2026-06-20T10:00:00.000Z" }),
    ],
    priceRules: prices,
  });

  assert.equal(utcWeekKey("2026-06-15T10:00:00.000Z"), "2026-W25");
  assert.equal(utcWeekKey("2026-06-20T10:00:00.000Z"), "2026-W25");
  assert.equal(report.buckets.length, 1);
  assert.equal(report.buckets[0]!.key, "2026-W25");
  assert.equal(report.buckets[0]!.planned.repeats, 3);
  assert.equal(report.buckets[0]!.planned.tokens_n, 0);
  assert.equal(report.buckets[0]!.actual.repeats, 2);
  assert.equal(report.total.planned.computed_cost_usd_n, 0);
  assert.equal(report.total.usage.tokens, undefined);
  assert.equal(report.total.usage.cost, undefined);
  assert.ok(Math.abs((report.total.usage.repeats ?? 0) - 2 / 3) < 1e-12);
});

test("per-harness planned cells keep their stacked hour instead of restacking", () => {
  const plan = makePlan([
    {
      harness: "codex",
      benchmark: "examples/sha256-node",
      model: "claude-opus-5",
      repeats: 1,
      rate_source: "history",
      rate: { tokens_in: 1_000_000, tokens_out: 0, cache_read_tokens: 0, cache_creation_tokens: 0, wall_clock_seconds: 3600 },
    },
    {
      harness: "claude-code",
      benchmark: "examples/sha256-node",
      model: "claude-opus-5",
      repeats: 1,
      rate_source: "history",
      rate: { tokens_in: 500_000, tokens_out: 0, cache_read_tokens: 0, cache_creation_tokens: 0, wall_clock_seconds: 60 },
    },
  ]);
  const report = compareConsumption({
    window: "hour",
    plan,
    harness: "claude-code",
    results: [makeRun({ timestamp: "2026-06-15T11:05:00.000Z", tokens_in: 400_000, tokens_out: 0 })],
    priceRules: prices,
  });
  assert.equal(report.total.planned.tokens_in, 500_000);
  assert.equal(report.buckets.length, 1);
  assert.equal(report.buckets[0]!.key, "2026-06-15T11:00:00.000Z");
  assert.equal(report.buckets[0]!.planned.tokens_in, 500_000);
  assert.equal(report.buckets[0]!.actual.tokens_in, 400_000);
});

test("usage fractions are unavailable without a plan and may exceed 100% when over plan", () => {
  const none = consumptionUsage(emptyConsumptionTotals(), {
    ...emptyConsumptionTotals(),
    repeats: 1,
    tokens_n: 1,
    tokens_in: 100,
  });
  assert.deepEqual(none, {});

  const over = consumptionUsage(
    { ...emptyConsumptionTotals(), tokens_n: 1, tokens_in: 100, tokens_out: 0, cost_usd_n: 1, cost_usd: 1, repeats: 1, wall_clock_seconds: 10 },
    { ...emptyConsumptionTotals(), tokens_n: 1, tokens_in: 150, tokens_out: 0, cost_usd_n: 1, cost_usd: 2, repeats: 2, wall_clock_seconds: 25 },
  );
  assert.equal(over.tokens, 1.5);
  assert.equal(over.cost, 2);
  assert.equal(over.wall, 2.5);
  assert.equal(over.repeats, 2);
});
