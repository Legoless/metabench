import { test } from "node:test";
import assert from "node:assert/strict";
import {
  claudeRunEnvironment,
  isClaudeRefusalFallbackEvent,
  parseClaudeModelUsage,
} from "../adapters/claude-code.js";

test("Claude runs disable refusal fallback to preserve the pinned primary model", () => {
  assert.deepEqual(claudeRunEnvironment(), {
    FORCE_COLOR: "0",
    NO_COLOR: "1",
    CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK: "1",
  });
  assert.equal(isClaudeRefusalFallbackEvent({ type: "system", subtype: "model_refusal_fallback" }), true);
  assert.equal(isClaudeRefusalFallbackEvent({ type: "system", subtype: "init" }), false);
});

test("parseClaudeModelUsage: parses the result event's per-model map (camelCase)", () => {
  const models = parseClaudeModelUsage({
    "claude-fable-5": {
      inputTokens: 1200,
      outputTokens: 300,
      cacheReadInputTokens: 5000,
      cacheCreationInputTokens: 700,
      costUSD: 0.42,
      contextWindow: 200000,
    },
    "claude-haiku-4-5-20251001": {
      inputTokens: 90,
      outputTokens: 10,
    },
  });
  assert.deepEqual(models, [
    {
      modelId: "claude-fable-5",
      tokensIn: 1200,
      tokensOut: 300,
      cacheReadTokens: 5000,
      cacheCreationTokens: 700,
      costUsd: 0.42,
    },
    {
      modelId: "claude-haiku-4-5-20251001",
      tokensIn: 90,
      tokensOut: 10,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
    },
  ]);
});

test("parseClaudeModelUsage: tolerates snake_case field names", () => {
  const models = parseClaudeModelUsage({
    m: { input_tokens: 5, output_tokens: 6, cache_read_input_tokens: 7, cache_creation_input_tokens: 8, cost_usd: 0.1 },
  });
  assert.deepEqual(models, [
    { modelId: "m", tokensIn: 5, tokensOut: 6, cacheReadTokens: 7, cacheCreationTokens: 8, costUsd: 0.1 },
  ]);
});

test("parseClaudeModelUsage: returns [] for absent/garbage input and skips non-record entries", () => {
  assert.deepEqual(parseClaudeModelUsage(undefined), []);
  assert.deepEqual(parseClaudeModelUsage(null), []);
  assert.deepEqual(parseClaudeModelUsage("x"), []);
  assert.deepEqual(parseClaudeModelUsage({ m: 42 }), []);
});
