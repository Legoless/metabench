import { test } from "node:test";
import assert from "node:assert/strict";
import { RunCostSchema, RunMetricsSchema } from "../results/schema.js";

test("RunMetricsSchema accepts the canonical run.json metrics shape", () => {
  const parsed = RunMetricsSchema.parse({
    tokens_in: 1300,
    tokens_out: 340,
    cache_read_tokens: 500,
    cache_creation_tokens: 20,
    cost_usd: 0.06,
    models: [
      {
        model: "gpt-5.5",
        tokens_in: 1200,
        tokens_out: 300,
        cache_read_tokens: 0,
        cache_creation_tokens: 0,
        cost_usd: 0.05,
      },
      {
        model: "gpt-5.4-mini",
        tokens_in: 100,
        tokens_out: 40,
        cache_read_tokens: 500,
        cache_creation_tokens: 20,
        cost_usd: 0.01,
      },
    ],
  });

  assert.equal(parsed.tokens_in, 1300);
  assert.equal(parsed.models?.[1]?.model, "gpt-5.4-mini");
});

test("RunMetricsSchema accepts a payload without cost_usd (dollar cost unavailable)", () => {
  const parsed = RunMetricsSchema.parse({
    tokens_in: 1300,
    tokens_out: 340,
    cache_read_tokens: 500,
    cache_creation_tokens: 20,
  });
  assert.equal(parsed.tokens_in, 1300);
  assert.equal(parsed.cost_usd, undefined);
});

test("RunMetricsSchema rejects negative counts and malformed model entries", () => {
  assert.equal(RunMetricsSchema.safeParse({ tokens_in: -1, tokens_out: 0 }).success, false);
  assert.equal(
    RunMetricsSchema.safeParse({
      tokens_in: 1,
      tokens_out: 0,
      models: [{ model: "", tokens_in: 1, tokens_out: 0 }],
    }).success,
    false,
  );
});

test("RunCostSchema persists incomplete usage separately from raw dollar availability", () => {
  const parsed = RunCostSchema.parse({
    tokens_in: 12,
    tokens_out: 3,
    cache_read_tokens: 4,
    cache_creation_tokens: 1,
    cost_usd: 0,
    cost_usd_available: false,
    usage_complete: false,
    wall_clock_seconds: 1,
    adapter_reported_wall_clock_seconds: 0.9,
    exit_reason: "agent_error",
  });
  assert.equal(parsed.cost_usd_available, false);
  assert.equal(parsed.usage_complete, false);
  assert.equal(parsed.tokens_in, 12, "partial counters stay available for diagnostics");
});
