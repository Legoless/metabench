import { test } from "node:test";
import assert from "node:assert/strict";
import { CodexAdapter, normalizeCodexUsage } from "../adapters/codex.js";

test("normalizeCodexUsage splits total input into non-cached plus cache read", () => {
  const usage = normalizeCodexUsage({
    input_tokens: 230626,
    cached_input_tokens: 201216,
    output_tokens: 3677,
    reasoning_output_tokens: 913,
  });

  assert.deepEqual(usage, {
    tokensIn: 29410,
    totalInputTokens: 230626,
    tokensOut: 3677,
    cacheReadTokens: 201216,
    reasoningTokens: 913,
  });
});

test("normalizeCodexUsage clamps malformed cached totals instead of going negative", () => {
  assert.deepEqual(normalizeCodexUsage({ input_tokens: 100, cached_input_tokens: 150 }), {
    tokensIn: 0,
    totalInputTokens: 100,
    cacheReadTokens: 150,
  });
});

test("CodexAdapter rejects secret-bearing config before any launch can expose argv", () => {
  assert.throws(
    () => new CodexAdapter({
      extensions: { config: { api_key: "fake-literal-secret" } },
    }),
    /environment-variable reference/,
  );
});
