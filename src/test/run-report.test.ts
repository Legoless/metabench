import { test } from "node:test";
import assert from "node:assert/strict";
import { parseRunReport, RUN_REPORT_BASENAME } from "../adapters/run-report.js";

test("parseRunReport: sums totals across models and applies defaults", () => {
  const parsed = parseRunReport(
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

test("parseRunReport: cost is 0 when no model reports one", () => {
  const parsed = parseRunReport(
    JSON.stringify({ models: [{ model: "m", input_tokens: 10, output_tokens: 5 }] }),
  );
  assert.equal(parsed.costUsd, 0);
  assert.equal(parsed.models[0]!.costUsd, undefined);
});

test("parseRunReport: rejects invalid JSON with a readable message", () => {
  assert.throws(() => parseRunReport("not json"), /run report is not valid JSON/);
});

test("parseRunReport: rejects contract violations (empty models, negatives, bad types)", () => {
  assert.throws(() => parseRunReport(JSON.stringify({ models: [] })), /violates the contract/);
  assert.throws(() => parseRunReport(JSON.stringify({})), /violates the contract/);
  assert.throws(
    () =>
      parseRunReport(
        JSON.stringify({ models: [{ model: "m", input_tokens: -1, output_tokens: 0 }] }),
      ),
    /violates the contract/,
  );
  assert.throws(
    () =>
      parseRunReport(
        JSON.stringify({ models: [{ model: "", input_tokens: 1, output_tokens: 0 }] }),
      ),
    /violates the contract/,
  );
  assert.throws(
    () =>
      parseRunReport(
        JSON.stringify({ models: [{ model: "m", input_tokens: "1", output_tokens: 0 }] }),
      ),
    /violates the contract/,
  );
});

test("run report basename is workspace-relative and dot-prefixed", () => {
  // The container path is /workspace/<basename>; keep it a hidden single file.
  assert.match(RUN_REPORT_BASENAME, /^\.[a-z0-9.-]+\.json$/);
});
