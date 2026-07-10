import { test } from "node:test";
import assert from "node:assert/strict";
import { parseUsageFile, USAGE_FILE_BASENAME } from "../adapters/usage-file.js";

test("parseUsageFile: sums totals across models and applies defaults", () => {
  const parsed = parseUsageFile(
    JSON.stringify({
      models: [
        { model: "gpt-5.5", input_tokens: 1200, output_tokens: 300, cost_usd: 0.05 },
        {
          model: "gpt-5.4-mini",
          input_tokens: 100,
          output_tokens: 40,
          cache_read_tokens: 500,
          cache_creation_tokens: 20,
          cost_usd: 0.01,
        },
      ],
    }),
  );
  assert.deepEqual(parsed.models[0], {
    modelId: "gpt-5.5",
    tokensIn: 1200,
    tokensOut: 300,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    costUsd: 0.05,
  });
  assert.equal(parsed.tokensIn, 1300);
  assert.equal(parsed.tokensOut, 340);
  assert.equal(parsed.cacheReadTokens, 500);
  assert.equal(parsed.cacheCreationTokens, 20);
  // Total cost is the per-model sum.
  assert.ok(Math.abs(parsed.costUsd - 0.06) < 1e-12);
});

test("parseUsageFile: cost is 0 when no model reports one", () => {
  const parsed = parseUsageFile(
    JSON.stringify({ models: [{ model: "m", input_tokens: 10, output_tokens: 5 }] }),
  );
  assert.equal(parsed.costUsd, 0);
  assert.equal(parsed.models[0]!.costUsd, undefined);
});

test("parseUsageFile: rejects invalid JSON with a readable message", () => {
  assert.throws(() => parseUsageFile("not json"), /usage file is not valid JSON/);
});

test("parseUsageFile: rejects contract violations (empty models, negatives, bad types)", () => {
  assert.throws(() => parseUsageFile(JSON.stringify({ models: [] })), /violates the contract/);
  assert.throws(() => parseUsageFile(JSON.stringify({})), /violates the contract/);
  assert.throws(
    () =>
      parseUsageFile(
        JSON.stringify({ models: [{ model: "m", input_tokens: -1, output_tokens: 0 }] }),
      ),
    /violates the contract/,
  );
  assert.throws(
    () =>
      parseUsageFile(
        JSON.stringify({ models: [{ model: "", input_tokens: 1, output_tokens: 0 }] }),
      ),
    /violates the contract/,
  );
  assert.throws(
    () =>
      parseUsageFile(
        JSON.stringify({ models: [{ model: "m", input_tokens: "1", output_tokens: 0 }] }),
      ),
    /violates the contract/,
  );
});

test("usage file basename is workspace-relative and dot-prefixed", () => {
  // The container path is /workspace/<basename>; keep it a hidden single file.
  assert.match(USAGE_FILE_BASENAME, /^\.[a-z0-9.-]+\.json$/);
});
