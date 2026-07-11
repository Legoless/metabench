import { test } from "node:test";
import assert from "node:assert/strict";
import { RunMetricsSchema } from "../results/schema.js";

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
