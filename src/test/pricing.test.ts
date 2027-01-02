import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BUILTIN_AS_OF,
  BUILTIN_PRICES,
  computeCost,
  computedCostFor,
  normalizeModelId,
  priceFor,
} from "../results/pricing.js";
import { loadPricingTable } from "../results/pricing-file.js";
import { computedRepeatCost, summarize } from "../results/aggregate.js";
import type { RunResult } from "../results/schema.js";

test("normalizeModelId strips a provider prefix to the model segment", () => {
  assert.equal(normalizeModelId("openai/gpt-5.4"), "gpt-5.4");
  assert.equal(normalizeModelId("anthropic/claude-opus-4-8"), "claude-opus-4-8");
  assert.equal(normalizeModelId("openrouter/openai/gpt-5"), "gpt-5");
  assert.equal(normalizeModelId("Claude-Opus-4-8"), "claude-opus-4-8");
});

test("priceFor matches most-specific prefix and tolerates date suffixes", () => {
  assert.equal(priceFor("claude-opus-4-8", BUILTIN_PRICES)?.output, 25);
  assert.equal(priceFor("claude-opus-4-8-20260115", BUILTIN_PRICES)?.input, 5);
  // 4.1 is the pricier deprecated tier — must not be shadowed by "claude-opus-4".
  assert.equal(priceFor("claude-opus-4-1", BUILTIN_PRICES)?.output, 75);
  assert.deepEqual(priceFor("gpt-6-astra", BUILTIN_PRICES), {
    input: 10,
    output: 50,
    cacheRead: 1,
    cacheWrite: 12.5,
  });
  assert.deepEqual(priceFor("gpt-5.6-sol", BUILTIN_PRICES), {
    input: 5,
    output: 30,
    cacheRead: 0.5,
    cacheWrite: 6.25,
  });
  assert.equal(priceFor("gpt-5.4-mini", BUILTIN_PRICES)?.input, 0.75);
  assert.equal(priceFor("openai/gpt-5.3-codex", BUILTIN_PRICES)?.output, 14);
  assert.equal(priceFor("gpt-5", BUILTIN_PRICES)?.input, 1.25);
  assert.deepEqual(priceFor("kimi-k3", BUILTIN_PRICES), {
    input: 3,
    output: 15,
    cacheRead: 0.3,
    cacheWrite: 3,
  });
  assert.equal(priceFor("kimi-code/k3", BUILTIN_PRICES)?.output, 15);
  assert.deepEqual(priceFor("grok-4.5", BUILTIN_PRICES), {
    input: 2,
    output: 6,
    cacheRead: 0.3,
  });
  assert.equal(priceFor("xai/grok-4.5", BUILTIN_PRICES)?.output, 6);
  assert.deepEqual(priceFor("grok-4.6", BUILTIN_PRICES), {
    input: 2,
    output: 6,
    cacheRead: 0.5,
  });
  assert.equal(priceFor("xai/grok-4.6", BUILTIN_PRICES)?.output, 6);
  assert.deepEqual(priceFor("grok-5-beta", BUILTIN_PRICES), {
    input: 1,
    output: 3,
    cacheRead: 0.1,
  });
});

test("priceFor returns undefined for an unknown or missing model", () => {
  assert.equal(priceFor("some-unlisted-model", BUILTIN_PRICES), undefined);
  assert.equal(priceFor(undefined, BUILTIN_PRICES), undefined);
});

test("Sol 6.1 aliases and snapshots use Standard input, output, and cache rates", () => {
  const price = { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 };
  const usage = { tokens_in: 100_000, tokens_out: 20_000, cache_read_tokens: 500_000, cache_creation_tokens: 50_000 };
  for (const model of ["gpt-6.1-sol", "openai/gpt-6.1-sol", "openrouter/OpenAI/GPT-6.1-Sol-20261003"]) {
    assert.deepEqual(priceFor(model, BUILTIN_PRICES), price);
    assert.equal(computedCostFor(model, usage, BUILTIN_PRICES), 0.575);
  }
  assert.equal(computedCostFor("gpt-6.3-sol", usage, BUILTIN_PRICES), undefined);
});

test("GPT 6.3 Astra aliases and snapshots use every published token rate", () => {
  const price = { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10 };
  const usage = { tokens_in: 100_000, tokens_out: 20_000, cache_read_tokens: 500_000, cache_creation_tokens: 50_000 };
  for (const model of ["gpt-6.3-astra", "openai/gpt-6.3-astra", "openrouter/OpenAI/GPT-6.3-Astra-20261211"]) {
    assert.deepEqual(priceFor(model, BUILTIN_PRICES), price, model);
    assert.ok(Math.abs(computedCostFor(model, usage, BUILTIN_PRICES)! - 2.3) < 1e-12, model);
  }
});

test("GPT 6.2 Sol and Astra aliases and snapshots use every published token rate", () => {
  const usage = { tokens_in: 100_000, tokens_out: 20_000, cache_read_tokens: 500_000, cache_creation_tokens: 50_000 };
  const cases = [
    ["gpt-6.2-sol", { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 }, 0.575],
    ["gpt-6.2-astra", { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10 }, 2.3],
  ] as const;
  for (const [model, price, expected] of cases) {
    for (const alias of [model, `openai/${model}`, `openrouter/OpenAI/${model.toUpperCase()}-20261118`]) {
      assert.deepEqual(priceFor(alias, BUILTIN_PRICES), price, alias);
      assert.ok(Math.abs(computedCostFor(alias, usage, BUILTIN_PRICES)! - expected) < 1e-12, alias);
    }
  }
});

test("Fable 5.2 aliases and snapshots use their own rates without changing Fable 5.1 or 5", () => {
  const price = { input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10 };
  const usage = { tokens_in: 100_000, tokens_out: 20_000, cache_read_tokens: 500_000, cache_creation_tokens: 50_000 };
  for (const model of ["claude-fable-5-2", "anthropic/claude-fable-5-2", "openrouter/Anthropic/Claude-Fable-5-2-20261109"]) {
    assert.deepEqual(priceFor(model, BUILTIN_PRICES), price, model);
    assert.ok(Math.abs(computedCostFor(model, usage, BUILTIN_PRICES)! - 2.2) < 1e-12, model);
  }
  assert.equal(priceFor("claude-fable-5-1", BUILTIN_PRICES)?.input, 10);
  assert.equal(priceFor("claude-fable-5", BUILTIN_PRICES)?.cacheRead, 1);
});

test("Opus 5.6 and Sonnet 5.6 aliases and snapshots use their own rates without changing Opus 5 or Sonnet 5", () => {
  const cases = [
    ["claude-opus-5-6", { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 }, 1.15],
    ["claude-sonnet-5-6", { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 }, 0.575],
  ] as const;
  const usage = { tokens_in: 100_000, tokens_out: 20_000, cache_read_tokens: 500_000, cache_creation_tokens: 50_000 };
  for (const [model, price, expected] of cases) {
    for (const alias of [model, `anthropic/${model}`, `openrouter/Anthropic/${model.toUpperCase()}-20261221`]) {
      assert.deepEqual(priceFor(alias, BUILTIN_PRICES), price, alias);
      assert.ok(Math.abs(computedCostFor(alias, usage, BUILTIN_PRICES)! - expected) < 1e-12, alias);
    }
  }
  assert.equal(priceFor("claude-opus-5", BUILTIN_PRICES)?.input, 5);
  assert.equal(priceFor("claude-sonnet-5", BUILTIN_PRICES)?.cacheRead, 0.2);
});

test("Terra 6.1 aliases and snapshots use every published token rate", () => {
  const price = { input: 1, output: 5, cacheRead: 0.05, cacheWrite: 1.25 };
  const usage = { tokens_in: 100_000, tokens_out: 20_000, cache_read_tokens: 500_000, cache_creation_tokens: 50_000 };
  for (const model of ["gpt-6.1-terra", "openai/gpt-6.1-terra", "openrouter/OpenAI/GPT-6.1-Terra-20261027"]) {
    assert.deepEqual(priceFor(model, BUILTIN_PRICES), price, model);
    assert.ok(Math.abs(computedCostFor(model, usage, BUILTIN_PRICES)! - 0.2875) < 1e-12, model);
  }
  assert.equal(computedCostFor("gpt-6.2-terra", usage, BUILTIN_PRICES), undefined);
});

test("Kimi K3.1 Pro, Highspeed and K3.2 Flash aliases use their own rates without changing K3", () => {
  const cases = [
    ["kimi-k3.1-pro", "k3.1-pro", { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2 }, 0.6],
    ["kimi-k3.1-pro-highspeed", "k3.1-pro-highspeed", { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 4 }, 1.1],
    ["kimi-k3.2-flash", "k3.2-flash", { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0.3 }, 0.072],
    ["kimi-k3", "k3", { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3 }, 0.9],
  ] as const;
  const usage = { tokens_in: 100_000, tokens_out: 20_000, cache_read_tokens: 500_000, cache_creation_tokens: 50_000 };
  for (const [model, bare, price, expected] of cases) {
    for (const alias of [model, bare, `moonshotai/${model}`, `kimi-code/${bare}`, `openrouter/moonshotai/${model.toUpperCase()}-20261023`]) {
      assert.deepEqual(priceFor(alias, BUILTIN_PRICES), price, alias);
      assert.equal(computedCostFor(alias, usage, BUILTIN_PRICES), expected, alias);
    }
  }
  for (const model of ["kimi-k3.2-pro", "kimi-code/k3.2-pro"]) {
    assert.notDeepEqual(priceFor(model, BUILTIN_PRICES), cases[0][2]);
    assert.notDeepEqual(priceFor(model, BUILTIN_PRICES), cases[1][2]);
  }
});

test("Haiku 5.5, Sonnet 5.5 and Luna aliases use their exact Standard base rates", () => {
  const cases = [
    ["claude-haiku-5-5", "anthropic", { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 }],
    ["claude-sonnet-5-5", "anthropic", { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 }],
    ["gpt-6-luna", "openai", { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 }],
  ] as const;
  for (const [model, provider, price] of cases) {
    for (const id of [model, `${provider}/${model}`, `openrouter/${provider}/${model.toUpperCase()}-20261007`]) {
      assert.deepEqual(priceFor(id, BUILTIN_PRICES), price, id);
    }
  }
  assert.equal(priceFor("claude-sonnet-5", BUILTIN_PRICES)?.cacheRead, 0.2);
  assert.equal(priceFor("claude-sonnet-5-20261001", BUILTIN_PRICES)?.cacheRead, 0.2);
  assert.equal(priceFor("claude-haiku-4-5", BUILTIN_PRICES)?.input, 1);
  assert.equal(priceFor("claude-haiku-5-6", BUILTIN_PRICES), undefined);
  assert.equal(priceFor("gpt-6.2-luna", BUILTIN_PRICES), undefined);
});

test("judged results and model breakdowns compute the same new-model reference costs", () => {
  const usage = { tokens_in: 100_000, tokens_out: 20_000, cache_read_tokens: 500_000, cache_creation_tokens: 50_000 };
  for (const [model, expected] of [["claude-haiku-5-5", 0.03125], ["claude-sonnet-5-5", 0.575], ["gpt-6-luna", 0.03125]] as const) {
    const run: RunResult = {
      schema: "metabench/result/v1", run_id: "pricing-test", repeat_index: 0,
      timestamp: "2026-10-08T00:00:00.000Z", metabench: { version: "0.1.0" },
      host: { os: "linux", arch: "x64", cpu: "test", cores: 4 },
      benchmark: { suite: "examples", task: "pricing", instruction: "default", manifest_sha: "manifest", content_sha: "content" },
      harness: { name: "test", version: "1.0", model }, execution: { isolated: true },
      run_cost: { ...usage, wall_clock_seconds: 60, adapter_reported_wall_clock_seconds: 60, cost_usd: 0, cost_usd_available: false, exit_reason: "success" },
      agent_claim: { contract_present: true, contract_valid: true, success: true, errors: [], outputs: [], files_unverified: [] },
      correctness: { completion: 0.75, score: 75, missing_required_files: [] }, artifacts: { judge: "judge.json" },
    };
    const attributed: RunResult = { ...run, run_cost: { ...run.run_cost, models: [{ model, ...usage }] } };
    assert.equal(computedRepeatCost(run, BUILTIN_PRICES), expected);
    assert.equal(computedRepeatCost(attributed, BUILTIN_PRICES), expected);
    for (const measured of [run, attributed]) {
      const summary = summarize([measured], BUILTIN_PRICES);
      assert.equal(summary.run_cost.computed_cost_usd.mean, expected);
      assert.equal(summary.run_cost.computed_cost_usd.n, 1);
      assert.equal(summary.correctness.completion.mean, 0.75);
      assert.equal(summary.correctness.score?.mean, 75);
    }
  }
});

test("Meta Muse models are priced; subscription-only Wonder Full at Wonder's API rates", () => {
  for (const id of ["muse-wonder-1.0", "meta/muse-wonder-1.0", "muse-wonder-full-1.0", "meta/muse-wonder-full-1.0"]) {
    assert.deepEqual(priceFor(id, BUILTIN_PRICES), { input: 4, output: 20, cacheRead: 0.2 }, id);
  }
  for (const id of ["muse-spark-1.3", "muse-spark-1.2", "muse-spark-1.1"]) {
    assert.deepEqual(priceFor(id, BUILTIN_PRICES), { input: 1.25, output: 4.25, cacheRead: 0.15 }, id);
  }
  // The contributor tiers share a prefix with their base model and must not fall through to it.
  for (const id of ["muse-spark-1.3-contributor", "muse-spark-1.2-contributor"]) {
    assert.deepEqual(priceFor(id, BUILTIN_PRICES), { input: 0.1, output: 0.2, cacheRead: 0.002 }, id);
  }
  // Main session of a captured Muse Code run: 21,032 uncached in, 19,968 cached, 540 out.
  const usage = { tokens_in: 21_032, tokens_out: 540, cache_read_tokens: 19_968, cache_creation_tokens: 0 };
  assert.ok(Math.abs(computedCostFor("muse-wonder-1.0", usage, BUILTIN_PRICES)! - 0.0989216) < 1e-12);

  // muse-wonder-full-1.0 (Muse Code Power/Maximum plans only) is an API-equivalent estimate.
  assert.ok(Math.abs(computedCostFor("muse-wonder-full-1.0", usage, BUILTIN_PRICES)! - 0.0989216) < 1e-12);
  const run: RunResult = {
    schema: "metabench/result/v1", run_id: "muse-full", repeat_index: 0,
    timestamp: "2026-10-12T00:00:00.000Z", metabench: { version: "0.1.0" },
    host: { os: "linux", arch: "arm64", cpu: "test", cores: 4 },
    benchmark: { suite: "examples", task: "pricing", instruction: "default", manifest_sha: "manifest", content_sha: "content" },
    harness: { name: "musecode", version: "1.4.6-R6000.1", model: "muse-wonder-full-1.0" }, execution: { isolated: true },
    run_cost: {
      ...usage, wall_clock_seconds: 60, adapter_reported_wall_clock_seconds: 60, cost_usd: 0, cost_usd_available: false,
      exit_reason: "success", models: [{ model: "muse-wonder-full-1.0", ...usage }],
    },
    agent_claim: { contract_present: true, contract_valid: true, success: true, errors: [], outputs: [], files_unverified: [] },
    correctness: { completion: 1, missing_required_files: [] }, artifacts: { judge: "judge.json" },
  };
  assert.ok(Math.abs(computedRepeatCost(run, BUILTIN_PRICES)! - 0.0989216) < 1e-12);
  const summary = summarize([run], BUILTIN_PRICES);
  assert.equal(summary.run_cost.computed_cost_usd.n, 1, "subscription run priced at the API-equivalent rate");
  assert.equal(summary.run_cost.cost_usd.n, 0);
});

test("Gemini 4 Carbon and Argon are priced at Google's introductory API rate for every effort id", () => {
  for (const id of [
    "gemini-4-carbon", "google/gemini-4-carbon", "gemini-4-carbon-low", "gemini-4-carbon-high",
    "gemini-4-argon", "google/gemini-4-argon", "gemini-4-argon-low", "gemini-4-argon-high",
  ]) {
    assert.deepEqual(priceFor(id, BUILTIN_PRICES), { input: 2, output: 10, cacheRead: 0.1 }, id);
  }
  // A captured agy result total: 14,438 uncached in, 9,720 cached, 540 out (thinking included).
  const usage = { tokens_in: 14_438, tokens_out: 540, cache_read_tokens: 9_720, cache_creation_tokens: 0 };
  assert.ok(Math.abs(computedCostFor("gemini-4-argon", usage, BUILTIN_PRICES)! - 0.035248) < 1e-12);
});

test("Gemini 4 Neon is priced at its Standard API rates for every effort id", () => {
  for (const id of [
    "gemini-4-neon", "google/gemini-4-neon", "gemini-4-neon-low", "gemini-4-neon-high",
  ]) {
    assert.deepEqual(priceFor(id, BUILTIN_PRICES), { input: 3, output: 15, cacheRead: 0.15 }, id);
  }
  const usage = { tokens_in: 1_000_000, tokens_out: 1_000_000, cache_read_tokens: 1_000_000, cache_creation_tokens: 0 };
  assert.ok(Math.abs(computedCostFor("gemini-4-neon", usage, BUILTIN_PRICES)! - 18.15) < 1e-12);
});

test("Gemini 4 Hydrogen is priced at its Standard API rates for every effort id", () => {
  for (const id of [
    "gemini-4-hydrogen", "google/gemini-4-hydrogen", "gemini-4-hydrogen-low", "gemini-4-hydrogen-high",
  ]) {
    assert.deepEqual(priceFor(id, BUILTIN_PRICES), { input: 1.5, output: 7.5, cacheRead: 0.075 }, id);
  }
  const usage = { tokens_in: 1_000_000, tokens_out: 1_000_000, cache_read_tokens: 1_000_000, cache_creation_tokens: 0 };
  assert.ok(Math.abs(computedCostFor("gemini-4-hydrogen", usage, BUILTIN_PRICES)! - 9.075) < 1e-12);
});

test("Gemini 4 Helium is priced at its Standard API rates for every effort id", () => {
  for (const id of [
    "gemini-4-helium", "google/gemini-4-helium", "gemini-4-helium-low", "gemini-4-helium-high",
    "gemini-helium", "google/gemini-helium", "gemini-helium-low", "gemini-helium-high",
  ]) {
    assert.deepEqual(priceFor(id, BUILTIN_PRICES), { input: 1.5, output: 7.5, cacheRead: 0.075 }, id);
  }
  const usage = { tokens_in: 1_000_000, tokens_out: 1_000_000, cache_read_tokens: 1_000_000, cache_creation_tokens: 0 };
  assert.ok(Math.abs(computedCostFor("gemini-4-helium", usage, BUILTIN_PRICES)! - 9.075) < 1e-12);
});

test("computeCost charges input/output/cache at their rates", () => {
  const price = { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 };
  // 1M input + 1M output = $5 + $25.
  assert.equal(
    computeCost({ tokens_in: 1_000_000, tokens_out: 1_000_000, cache_read_tokens: 0, cache_creation_tokens: 0 }, price),
    30,
  );
  // cache read billed at the cache rate.
  assert.equal(
    computeCost({ tokens_in: 0, tokens_out: 0, cache_read_tokens: 1_000_000, cache_creation_tokens: 0 }, price),
    0.5,
  );
});

test("DeepSeek V4.1 Flash uses the same reference prices through OpenRouter", () => {
  const price = { input: 0.15, output: 0.6, cacheRead: 0.003 };
  const usage = { tokens_in: 100_000, tokens_out: 20_000, cache_read_tokens: 500_000, cache_creation_tokens: 50_000 };
  for (const model of ["deepseek-v4.1-flash", "deepseek/deepseek-v4.1-flash", "openrouter/deepseek/deepseek-v4.1-flash", "openrouter/deepseek/deepseek-v4.1-flash-1214", "deepseek-flash", "deepseek/deepseek-flash", "deepseek/deepseek-flash-2026-12-14"]) {
    assert.deepEqual(priceFor(model, BUILTIN_PRICES), price);
    assert.equal(computedCostFor(model, usage, BUILTIN_PRICES), 0.036);
  }
  assert.equal(computedCostFor("deepseek-v4.2-flash", usage, BUILTIN_PRICES), undefined);
});

test("Qwen4 Max uses Alibaba's Singapore list rates through OpenRouter", () => {
  const price = { input: 1.5, output: 4.5, cacheRead: 0.075, cacheWrite: 1.875 };
  const usage = { tokens_in: 1_000_000, tokens_out: 1_000_000, cache_read_tokens: 1_000_000, cache_creation_tokens: 1_000_000 };
  for (const model of ["qwen4-max", "qwen/qwen4-max", "openrouter/qwen/qwen4-max", "openrouter/Qwen/Qwen4-Max"]) {
    assert.deepEqual(priceFor(model, BUILTIN_PRICES), price);
    assert.equal(computedCostFor(model, usage, BUILTIN_PRICES), 7.95);
  }
  assert.equal(computedCostFor("qwen4-flash", usage, BUILTIN_PRICES), undefined);
});

test("Qwen4 35B A3B uses Alibaba's Singapore list rates through OpenRouter", () => {
  const price = { input: 0.06, output: 0.36, cacheRead: 0.003, cacheWrite: 0.075 };
  const usage = { tokens_in: 1_000_000, tokens_out: 1_000_000, cache_read_tokens: 1_000_000, cache_creation_tokens: 1_000_000 };
  for (const model of ["qwen4-35b-a3b", "qwen/qwen4-35b-a3b", "openrouter/qwen/qwen4-35b-a3b", "openrouter/Qwen/Qwen4-35B-A3B", "qwen/qwen4-35b-a3b-20261203"]) {
    assert.deepEqual(priceFor(model, BUILTIN_PRICES), price);
    assert.ok(Math.abs(computedCostFor(model, usage, BUILTIN_PRICES)! - 0.498) < 1e-9);
  }
  assert.equal(computedCostFor("qwen4-35b", usage, BUILTIN_PRICES), undefined);
});

test("MiniMax M4 uses MiniMax's official API rates across direct and OpenRouter ids", () => {
  const price = { input: 0.8, output: 3.1, cacheRead: 0.05 };
  const usage = { tokens_in: 1_000_000, tokens_out: 1_000_000, cache_read_tokens: 1_000_000, cache_creation_tokens: 1_000_000 };
  for (const model of ["MiniMax-M4", "minimax/MiniMax-M4", "openrouter/minimax/minimax-m4", "minimax/minimax-m4-20261203"]) {
    assert.deepEqual(priceFor(model, BUILTIN_PRICES), price);
    assert.ok(Math.abs(computedCostFor(model, usage, BUILTIN_PRICES)! - 4.75) < 1e-9);
  }
  assert.equal(computedCostFor("minimax-m3", usage, BUILTIN_PRICES), undefined);
});

test("computeCost falls back cache rates to the input rate when unpriced", () => {
  const price = { input: 2, output: 8 }; // no cache rates
  assert.equal(
    computeCost({ tokens_in: 0, tokens_out: 0, cache_read_tokens: 1_000_000, cache_creation_tokens: 0 }, price),
    2,
  );
});

test("computeCost prices the recorded Kimi K3 benchmark usage", () => {
  const price = priceFor("k3", BUILTIN_PRICES);
  assert.ok(price);
  assert.equal(
    computeCost({
      tokens_in: 8_935,
      tokens_out: 4_675,
      cache_read_tokens: 214_016,
      cache_creation_tokens: 0,
    }, price),
    0.1611348,
  );
});

test("loadPricingTable uses built-ins by default and a file override first", async () => {
  const builtin = loadPricingTable({});
  assert.equal(builtin.source, "table");
  assert.equal(builtin.asOf, BUILTIN_AS_OF);
  assert.equal(priceFor("claude-opus-4-8", builtin.rules)?.output, 25);

  const dir = await mkdtemp(join(tmpdir(), "metabench-prices-"));
  const file = join(dir, "prices.json");
  await writeFile(
    file,
    JSON.stringify({ as_of: "2099-01-01", prices: [{ match: "claude-opus-4-8", input: 1, output: 2 }] }),
    "utf8",
  );
  const overridden = loadPricingTable({ METABENCH_PRICES_FILE: file });
  assert.equal(overridden.source, "file");
  assert.equal(overridden.asOf, "2099-01-01");
  assert.equal(priceFor("claude-opus-4-8", overridden.rules)?.output, 2, "file rule wins over the built-in");
  // built-ins still serve as fallback for models the file omits.
  assert.equal(priceFor("gpt-5.4", overridden.rules)?.output, 15);
});

// claude-opus-5 prefix-matches nothing in the Opus 4.x family
// ("claude-opus-5".startsWith("claude-opus-4") is false), so without its own
// rule it priced as unknown and dropped silently off the comparable-cost axis
// while the harness-reported dollar figure still showed a number.
test("claude-opus-5 has its own price rule and does not collide with the 4.x family", () => {
  const opus5 = priceFor("claude-opus-5", BUILTIN_PRICES);
  assert.equal(opus5?.input, 5);
  assert.equal(opus5?.output, 25);
  assert.equal(opus5?.cacheRead, 0.5);
  assert.equal(opus5?.cacheWrite, 6.25);
  // It must not be served by, or shadow, the neighbouring Opus rules.
  assert.equal(priceFor("claude-opus-4-8", BUILTIN_PRICES)?.input, 5);
  assert.equal(priceFor("claude-opus-4", BUILTIN_PRICES)?.input, 15);
  // Every shipped built-in profile's model must be priceable, or its cost
  // column silently empties out.
  for (const model of [
    "claude-fable-5-1", "claude-opus-5", "grok-4.6", "gpt-6-astra", "kimi-k3", "muse-wonder-1.0", "gemini-4-argon",
  ]) {
    assert.ok(priceFor(model, BUILTIN_PRICES), `${model} is unpriced`);
  }
});

test("a malformed METABENCH_PRICES_FILE fails loudly instead of silently doing nothing", async () => {
  const dir = await mkdtemp(join(tmpdir(), "metabench-prices-bad-"));
  let n = 0;
  const load = async (body: unknown) => {
    const file = join(dir, `${n++}.json`);
    await writeFile(file, JSON.stringify(body), "utf8");
    return () => loadPricingTable({ METABENCH_PRICES_FILE: file });
  };
  assert.throws(await load({ rules: [] }), /"prices" must be an array/);
  assert.throws(
    await load({ prices: [{ match: "m", input: 1, output: 2 }, { match: "m2", input: 1, output: 2, cache_read: 0.1 }] }),
    /prices\[1\] is invalid.*cache_read/,
  );
  assert.throws(await load({ prices: [{ match: "m", input: "1", output: 2 }] }), /prices\[0\] is invalid.*input/);
});

test("Opus 5.5 and Sonnet 5 carry their own prices", () => {
  assert.deepEqual(priceFor("claude-opus-5-5", BUILTIN_PRICES), { input: 4, output: 20, cacheWrite: 5, cacheRead: 0.2 });
  assert.deepEqual(priceFor("claude-sonnet-5", BUILTIN_PRICES), { input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.2 });
  // Opus 5.5 must not be served by the claude-opus-5 prefix, nor shadow it.
  assert.equal(priceFor("claude-opus-5", BUILTIN_PRICES)?.input, 5);
});

test("claude-fable-5-1 is not priced by the claude-fable-5 prefix", () => {
  const fable51 = priceFor("claude-fable-5-1", BUILTIN_PRICES);
  const fable5 = priceFor("claude-fable-5", BUILTIN_PRICES);
  assert.equal(fable51?.input, 10);
  assert.equal(fable51?.output, 50);
  assert.equal(fable51?.cacheRead, 0.25);
  assert.equal(fable5?.cacheRead, 1);
});
