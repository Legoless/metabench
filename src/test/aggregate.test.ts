import { test } from "node:test";
import assert from "node:assert/strict";
import { summarize, UNSCORED_EXIT_REASONS } from "../results/aggregate.js";
import type { ModelUsageBreakdown, RunResult } from "../results/schema.js";
import type { PriceRule } from "../results/pricing.js";

interface RunOverrides {
  repeat_index?: number;
  wall_clock_seconds?: number;
  tokens_in?: number;
  tokens_out?: number;
  cost_usd?: number;
  cost_usd_available?: boolean;
  usage_complete?: boolean;
  harness_name?: string;
  models?: ModelUsageBreakdown[];
  exit_reason?: string;
  // Completion as a 0.0–1.0 fraction.
  completion?: number;
  score?: number;
  isolated?: boolean;
}

function makeRun(overrides: RunOverrides = {}): RunResult {
  return {
    schema: "metabench/result/v1",
    run_id: "run-20260612-abc",
    repeat_index: overrides.repeat_index ?? 0,
    timestamp: "2026-06-12T00:00:00.000Z",
    metabench: { version: "0.1.0", commit: "abc1234" },
    host: { os: "darwin", arch: "arm64", cpu: "Apple M3", cores: 8 },
    benchmark: {
      suite: "mining",
      task: "randomx",
      instruction: "default",
      manifest_sha: "manifest-sha-1",
      content_sha: "content-sha-1",
    },
    harness: { name: overrides.harness_name ?? "echo", version: "1.0.0", model: "test-model" },
    execution: {
      isolated: overrides.isolated ?? true,
      benchmark_fingerprint_ok: true,
      image_ref: "metabench/mining-randomx:latest",
      image_id: "sha256:imagedigest",
      reference_image_ref: "metabench/mining-randomx-ref:latest",
      reference_image_id: "sha256:refdigest",
    },
    run_cost: {
      wall_clock_seconds: overrides.wall_clock_seconds ?? 60,
      adapter_reported_wall_clock_seconds: 58,
      tokens_in: overrides.tokens_in ?? 1000,
      tokens_out: overrides.tokens_out ?? 500,
      cache_read_tokens: 0,
      cache_creation_tokens: 0,
      cost_usd: overrides.cost_usd ?? 1,
      ...(overrides.cost_usd_available === false ? { cost_usd_available: false } : {}),
      ...(overrides.usage_complete === false ? { usage_complete: false } : {}),
      ...(overrides.models ? { models: overrides.models } : {}),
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
    correctness: {
      completion: overrides.completion ?? 1,
      ...(typeof overrides.score === "number" ? { score: overrides.score } : {}),
      missing_required_files: [],
    },
    artifacts: { judge: "judge.json" },
  };
}

test("stats: mean/stddev (Bessel)/min/max/n match hand-computed values", () => {
  // wall_clock series 2, 4, 9: mean = 15/3 = 5; sample variance =
  // ((2-5)^2 + (4-5)^2 + (9-5)^2) / (3-1) = (9 + 1 + 16) / 2 = 13.
  const runs = [
    makeRun({ repeat_index: 0, wall_clock_seconds: 2 }),
    makeRun({ repeat_index: 1, wall_clock_seconds: 4 }),
    makeRun({ repeat_index: 2, wall_clock_seconds: 9 }),
  ];
  const summary = summarize(runs);

  assert.equal(summary.schema, "metabench/summary/v1");
  assert.equal(summary.repeats, 3);
  assert.deepEqual(summary.run_cost.wall_clock_seconds, {
    mean: 5,
    median: 4,
    stddev: Math.sqrt(13),
    mad: 2,
    cv: Math.sqrt(13) / 5,
    min: 2,
    max: 9,
    n: 3,
  });
});

test("stats: n=1 gives stddev 0 and mean=min=max", () => {
  const summary = summarize([makeRun({ wall_clock_seconds: 42 })]);
  assert.deepEqual(summary.run_cost.wall_clock_seconds, {
    mean: 42,
    median: 42,
    stddev: 0,
    mad: 0,
    cv: 0,
    min: 42,
    max: 42,
    n: 1,
  });
  assert.equal(summary.repeats, 1);
});

test("exit_reasons histogram counts mixed success/agent_error/infra_error", () => {
  const runs = [
    makeRun({ repeat_index: 0, exit_reason: "success" }),
    makeRun({ repeat_index: 1, exit_reason: "agent_error" }),
    makeRun({ repeat_index: 2, exit_reason: "success" }),
    makeRun({ repeat_index: 3, exit_reason: "infra_error" }),
  ];
  assert.deepEqual(summarize(runs).run_cost.exit_reasons, {
    success: 2,
    agent_error: 1,
    infra_error: 1,
  });
});

test("infra_error repeats are excluded from the scored stat blocks", () => {
  // A perfect agent with one orchestrator-fault repeat must not have its
  // means deflated by the degenerate zeros.
  const runs = [
    makeRun({ repeat_index: 0, completion: 1, cost_usd: 2 }),
    makeRun({
      repeat_index: 1,
      exit_reason: "infra_error",
      completion: 0,
      cost_usd: 0,
      wall_clock_seconds: 0,
    }),
    makeRun({ repeat_index: 2, completion: 1, cost_usd: 4 }),
  ];
  const summary = summarize(runs);
  assert.equal(summary.repeats, 3);
  assert.equal(summary.scored_repeats, 2);
  assert.equal(summary.correctness.completion.mean, 1);
  assert.equal(summary.correctness.completion.n, 2);
  assert.equal(summary.correctness.all_passed_count, 2);
  assert.equal(summary.run_cost.cost_usd.mean, 3);
  // The infra repeat still shows up where it belongs.
  assert.equal(summary.run_cost.exit_reasons.infra_error, 1);
});

test("unavailable raw cost is not reported as zero", () => {
  const summary = summarize([
    makeRun({ repeat_index: 0, cost_usd: 0, cost_usd_available: false }),
  ]);
  assert.equal(summary.run_cost.cost_usd.n, 0);
  assert.equal(summary.run_cost.computed_cost_usd.n, 0);
});

const TEST_PRICES: PriceRule[] = [
  // Simple round prices so the expected dollars are exact.
  { match: "big-model", price: { input: 10, output: 20 } },
  { match: "small-model", price: { input: 1, output: 2 } },
  { match: "test-model", price: { input: 4, output: 8 } },
];

test("priced custom runs without metrics keep raw zeros diagnostic but exclude usage and cost stats", () => {
  const summary = summarize([
    makeRun({
      harness_name: "custom",
      tokens_in: 0,
      tokens_out: 0,
      cost_usd: 0,
      cost_usd_available: false,
      usage_complete: false,
    }),
  ], TEST_PRICES);
  assert.equal(summary.correctness.completion.n, 1);
  assert.equal(summary.run_cost.wall_clock_seconds.n, 1);
  assert.equal(summary.run_cost.tokens_in.n, 0);
  assert.equal(summary.run_cost.tokens_out.n, 0);
  assert.equal(summary.run_cost.cost_usd.n, 0);
  assert.equal(summary.run_cost.computed_cost_usd.n, 0);
  assert.equal(summary.run_cost.models, undefined);
});

test("complete tokens remain priceable when raw dollars are unavailable", () => {
  const summary = summarize([
    // A clean adapter run may later be promoted to agent_error by grading;
    // terminal usage remains complete unless usage_complete is explicitly false.
    makeRun({ cost_usd: 0, cost_usd_available: false, exit_reason: "agent_error" }),
  ], TEST_PRICES);
  assert.equal(summary.run_cost.cost_usd.n, 0);
  assert.equal(summary.run_cost.tokens_in.n, 1);
  assert.equal(summary.run_cost.computed_cost_usd.n, 1);
  assert.ok(Math.abs(summary.run_cost.computed_cost_usd.mean - 0.008) < 1e-12);
  assert.equal(summary.run_cost.models?.[0]?.cost_usd, undefined);
  assert.ok(Math.abs(summary.run_cost.models?.[0]?.computed_cost_usd! - 0.008) < 1e-12);
});

test("available raw dollars remain reportable when token capture is incomplete", () => {
  const summary = summarize([
    makeRun({ cost_usd: 0.25, usage_complete: false }),
  ], TEST_PRICES);
  assert.equal(summary.run_cost.tokens_in.n, 0);
  assert.equal(summary.run_cost.cost_usd.n, 1);
  assert.equal(summary.run_cost.cost_usd.mean, 0.25);
  assert.equal(summary.run_cost.computed_cost_usd.n, 0);
  assert.equal(summary.run_cost.models, undefined);
});

test("per-model summary averages the breakdown over scored repeats", () => {
  const breakdown = (tokens: number, bigModelCost?: number): ModelUsageBreakdown[] => [
    {
      model: "big-model",
      tokens_in: tokens,
      tokens_out: tokens / 2,
      cache_read_tokens: 0,
      cache_creation_tokens: 0,
      ...(bigModelCost === undefined ? {} : { cost_usd: bigModelCost }),
    },
    {
      model: "small-model",
      tokens_in: 100,
      tokens_out: 10,
      cache_read_tokens: 0,
      cache_creation_tokens: 0,
      cost_usd: 0.5,
    },
  ];
  const runs = [
    makeRun({ repeat_index: 0, models: breakdown(1000, 0.25) }),
    makeRun({ repeat_index: 1, models: breakdown(3000) }),
  ];
  const summary = summarize(runs, TEST_PRICES);
  const models = summary.run_cost.models!;
  assert.deepEqual(
    models.map((m) => [m.model, m.tokens_in, m.tokens_out, m.cost_usd]),
    [
      ["big-model", 2000, 1000, undefined],
      ["small-model", 100, 10, 0.5],
    ],
  );
  // Priced from the mean usage: 2000×$10/M + 1000×$20/M.
  assert.ok(Math.abs(models[0]!.computed_cost_usd! - 0.04) < 1e-12);
  // computed_cost_usd sums every model of each repeat.
  // repeat 0: (1000×10 + 500×20 + 100×1 + 10×2)/1M = 0.02012
  // repeat 1: (3000×10 + 1500×20 + 100×1 + 10×2)/1M = 0.06012
  assert.ok(Math.abs(summary.run_cost.computed_cost_usd.mean - 0.04012) < 1e-12);
});

test("a repeat without a breakdown contributes its flat totals under harness.model", () => {
  const runs = [
    makeRun({
      repeat_index: 0,
      models: [
        {
          model: "big-model",
          tokens_in: 500,
          tokens_out: 50,
          cache_read_tokens: 0,
          cache_creation_tokens: 0,
        },
      ],
    }),
    // No breakdown: tokens_in/out default to 1000/500, harness.model is test-model.
    makeRun({ repeat_index: 1 }),
  ];
  const summary = summarize(runs, TEST_PRICES);
  assert.deepEqual(
    summary.run_cost.models!.map((m) => [m.model, m.tokens_in, m.tokens_out]),
    [
      ["big-model", 250, 25],
      ["test-model", 500, 250],
    ],
  );
});

test("computed cost is withheld when any breakdown model is unpriced", () => {
  const runs = [
    makeRun({
      repeat_index: 0,
      models: [
        {
          model: "big-model",
          tokens_in: 1000,
          tokens_out: 0,
          cache_read_tokens: 0,
          cache_creation_tokens: 0,
        },
        {
          model: "mystery-model",
          tokens_in: 1000,
          tokens_out: 0,
          cache_read_tokens: 0,
          cache_creation_tokens: 0,
        },
      ],
    }),
  ];
  const summary = summarize(runs, TEST_PRICES);
  // A partial per-model sum would silently understate the total.
  assert.equal(summary.run_cost.computed_cost_usd.n, 0);
  const mystery = summary.run_cost.models!.find((m) => m.model === "mystery-model")!;
  assert.equal(mystery.computed_cost_usd, undefined);
});

test("summary identity comes from the first scored run when repeat 0 infra-failed", () => {
  const infraHead = makeRun({ repeat_index: 0, exit_reason: "infra_error" });
  // Degenerate results omit harness.model — the head pick must skip them.
  delete (infraHead.harness as { model?: string }).model;
  const scored = makeRun({ repeat_index: 1 });
  const summary = summarize([infraHead, scored]);
  assert.equal(summary.harness.model, "test-model");
  assert.equal(summary.scored_repeats, 1);
});

test("all_passed_count counts only runs with completion exactly 1", () => {
  const runs = [
    makeRun({ repeat_index: 0, completion: 1 }),
    makeRun({ repeat_index: 1, completion: 0.5 }),
    makeRun({ repeat_index: 2, completion: 0.99 }),
    makeRun({ repeat_index: 3, completion: 1 }),
  ];
  assert.equal(summarize(runs).correctness.all_passed_count, 2);
});

test("completion and deterministic scores are summarized separately", () => {
  const summary = summarize([
    makeRun({ repeat_index: 0, completion: 0.8, score: 72 }),
    makeRun({ repeat_index: 1, completion: 0.9, score: 84 }),
    makeRun({ repeat_index: 2, completion: 1 }),
  ]);
  assert.ok(Math.abs(summary.correctness.completion.mean - 0.9) < 1e-9);
  assert.equal(summary.correctness.completion.n, 3);
  assert.equal(summary.correctness.score.mean, 78);
  assert.equal(summary.correctness.score.n, 2, "only score-bearing repeats contribute to score stats");
});

test("summary.execution is copied from the head run", () => {
  const runs = [
    makeRun({ repeat_index: 0, isolated: false }),
    makeRun({ repeat_index: 1, isolated: true }),
  ];
  const summary = summarize(runs);
  assert.deepEqual(summary.execution, { isolated: false });
  // Identity blocks also come from the head run.
  assert.equal(summary.run_id, runs[0]!.run_id);
  assert.deepEqual(summary.benchmark, runs[0]!.benchmark);
  assert.deepEqual(summary.harness, runs[0]!.harness);
});

test("summarize([]) throws", () => {
  assert.throws(() => summarize([]), /Cannot summarize empty runs/);
});

test("computed cost falls back to flat totals when the breakdown is partially attributed", () => {
  const runs = [
    makeRun({
      repeat_index: 0,
      // models cover only ~10% of the flat 1500 tokens (unattributed steps).
      models: [
        {
          model: "big-model",
          tokens_in: 100,
          tokens_out: 50,
          cache_read_tokens: 0,
          cache_creation_tokens: 0,
        },
      ],
    }),
  ];
  const summary = summarize(runs, TEST_PRICES);
  // Pricing only the attributed bucket would understate; flat totals are priced
  // via harness.model (test-model): (1000×4 + 500×8)/1M = 0.008.
  assert.ok(Math.abs(summary.run_cost.computed_cost_usd.mean - 0.008) < 1e-12);
});

test("computed cost stays per-model when the breakdown covers the flat totals", () => {
  const runs = [
    makeRun({
      repeat_index: 0,
      // 950+500 = 1450 of the flat 1500 tokens (>= 95%): complete attribution.
      models: [
        {
          model: "big-model",
          tokens_in: 950,
          tokens_out: 500,
          cache_read_tokens: 0,
          cache_creation_tokens: 0,
        },
      ],
    }),
  ];
  const summary = summarize(runs, TEST_PRICES);
  // Priced per model: (950×10 + 500×20)/1M = 0.0195.
  assert.ok(Math.abs(summary.run_cost.computed_cost_usd.mean - 0.0195) < 1e-12);
});

// A provider policy block is not an attempt at the task. Averaging its zero in
// reads as "the model cannot do this", which is a different claim entirely.
test("model_refusal repeats are excluded from the stat blocks but stay visible", () => {
  const summary = summarize([
    makeRun({ repeat_index: 0, completion: 1, exit_reason: "success" }),
    makeRun({ repeat_index: 1, completion: 0, exit_reason: "model_refusal" }),
  ]);
  assert.equal(summary.repeats, 2);
  assert.equal(summary.scored_repeats, 1);
  assert.equal(summary.correctness.completion.mean, 1);
  assert.equal(summary.correctness.completion.n, 1);
  // The refusal is still reported — excluded from the average, not hidden.
  assert.equal(summary.run_cost.exit_reasons.model_refusal, 1);
});

test("a run that was refused every time reports no measurement rather than zero", () => {
  const summary = summarize([
    makeRun({ repeat_index: 0, completion: 0, exit_reason: "model_refusal" }),
    makeRun({ repeat_index: 1, completion: 0, exit_reason: "model_refusal" }),
  ]);
  assert.equal(summary.scored_repeats, 0);
  // n === 0 is what the renderers turn into "-", not "0.0%".
  assert.equal(summary.correctness.completion.n, 0);
  assert.equal(summary.run_cost.exit_reasons.model_refusal, 2);
});

test("agent_error repeats stay scored — a timeout is a real attempt that ran out of clock", () => {
  const summary = summarize([
    makeRun({ repeat_index: 0, completion: 1, exit_reason: "success" }),
    makeRun({ repeat_index: 1, completion: 0, exit_reason: "agent_error" }),
  ]);
  assert.equal(summary.scored_repeats, 2);
  assert.equal(summary.correctness.completion.mean, 0.5);
});

// Both signals were captured per repeat and thrown away at summary time, so a
// run crippled by the egress allowlist read exactly like a weak model.
test("a degraded run surfaces proxy_denied and model_unrecognized in the summary", () => {
  const denied = makeRun({ repeat_index: 0, completion: 0 });
  denied.execution.network = { mode: "model-apis", enforced: true, proxy_denied: 7, allow: [] } as never;
  denied.harness = { ...denied.harness, model_unrecognized: true } as never;
  const summary = summarize([denied]);
  assert.equal(summary.execution.proxy_denied, 7);
  assert.equal(summary.execution.model_unrecognized, true);
});

test("a clean run carries neither degradation flag", () => {
  const summary = summarize([makeRun({ completion: 1 })]);
  assert.equal(summary.execution.proxy_denied, undefined);
  assert.equal(summary.execution.model_unrecognized, undefined);
});

// An expired key or a CLI that exits immediately used to publish a clean 0%
// row at $0 spend across a whole suite, indistinguishable from measurement.
test("a harness that never ran is flagged rather than reported as 0%", () => {
  const summary = summarize([
    makeRun({ repeat_index: 0, completion: 0, tokens_in: 0, tokens_out: 0, exit_reason: "agent_error" }),
    makeRun({ repeat_index: 1, completion: 0, tokens_in: 0, tokens_out: 0, exit_reason: "crashed" }),
  ]);
  assert.equal(summary.execution.no_model_activity, true);
});

test("a trusted zero-token stub that succeeds is not mistaken for a dead harness", () => {
  const summary = summarize([
    makeRun({ completion: 1, tokens_in: 0, tokens_out: 0, exit_reason: "success" }),
  ]);
  assert.equal(summary.execution.no_model_activity, undefined);
});

test("a harness that spent tokens and failed is a real measurement, not a dead CLI", () => {
  const summary = summarize([
    makeRun({ completion: 0, tokens_in: 5000, tokens_out: 900, exit_reason: "agent_error" }),
  ]);
  assert.equal(summary.execution.no_model_activity, undefined);
});

// A harness with no machine-readable usage (custom without a usage file, grok
// with a truncated stream) reports zero tokens on a real attempt. Flagging on
// zero tokens alone would slander it as a dead CLI.
test("a zero-token harness that actually scored is not called a dead CLI", () => {
  const summary = summarize([
    makeRun({ completion: 0.6, tokens_in: 0, tokens_out: 0, exit_reason: "agent_error" }),
  ]);
  assert.equal(summary.execution.no_model_activity, undefined);
});

// The viewer ships as a generated JS string and cannot import the constant, so
// the list is duplicated. Pin them together or a future exit reason gets
// excluded from the CLI report and averaged into the HTML one.
test("the viewer's mirrored UNSCORED_EXIT_REASONS matches the aggregator's", async () => {
  const { readFile } = await import("node:fs/promises");
  const { dirname, join, resolve } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
  const viewer = await readFile(join(repoRoot, "src", "results", "viewer.ts"), "utf8");
  const match = viewer.match(/var UNSCORED_EXIT_REASONS=\[([^\]]*)\];/);
  assert.ok(match, "viewer.ts no longer declares UNSCORED_EXIT_REASONS");
  const mirrored = match[1]!.split(",").map((part) => part.trim().replace(/^'|'$/g, ""));
  assert.deepEqual(mirrored, [...UNSCORED_EXIT_REASONS]);
});
