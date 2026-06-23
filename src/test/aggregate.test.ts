import { test } from "node:test";
import assert from "node:assert/strict";
import { summarize } from "../results/aggregate.js";
import type { RunResult } from "../results/schema.js";

interface RunOverrides {
  repeat_index?: number;
  pass_rate?: number;
  fixtures_passed?: number;
  wall_clock_seconds?: number;
  tokens_in?: number;
  tokens_out?: number;
  cost_usd?: number;
  exit_reason?: string;
  agent_hps?: number;
  reference_hps?: number;
  throughput_ratio?: number;
  wallclock_ratio?: number;
  completion?: number;
  score?: number;
  score_label?: string;
  docker_enabled?: boolean;
  isolated?: boolean;
}

const FIXTURES_TOTAL = 10;

function makeRun(overrides: RunOverrides = {}): RunResult {
  const fixturesPassed = overrides.fixtures_passed ?? FIXTURES_TOTAL;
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
      track: "default",
      manifest_sha: "manifest-sha-1",
      content_sha: "content-sha-1",
    },
    harness: { name: "echo", version: "1.0.0", model: "test-model" },
    execution: {
      docker_enabled: overrides.docker_enabled ?? true,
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
      usage_source: "harness_reported",
      exit_reason: overrides.exit_reason ?? "success",
    },
    agent_claim: {
      contract_present: true,
      contract_valid: true,
      errors: [],
      implementations: [],
      files_unverified: [],
    },
    correctness: {
      fixtures_total: FIXTURES_TOTAL,
      fixtures_passed: fixturesPassed,
      fixtures_failed: FIXTURES_TOTAL - fixturesPassed,
      pass_rate: overrides.pass_rate ?? fixturesPassed / FIXTURES_TOTAL,
      completion: overrides.completion ?? (overrides.pass_rate ?? fixturesPassed / FIXTURES_TOTAL) * 100,
      ...(typeof overrides.score === "number" ? { score: overrides.score } : {}),
      ...(overrides.score_label ? { score_label: overrides.score_label } : {}),
      missing_required_files: [],
      failures: [],
    },
    performance: {
      agent: {
        hashes_per_second: overrides.agent_hps ?? 100,
        wall_clock_seconds: 5,
        threads: 1,
        duration_seconds: 5,
      },
      reference: {
        hashes_per_second: overrides.reference_hps ?? 50,
        wall_clock_seconds: 5,
        threads: 1,
        duration_seconds: 5,
        cached: true,
        measured_at: "2026-06-11T00:00:00.000Z",
      },
      throughput_ratio: overrides.throughput_ratio ?? 2,
      wallclock_ratio: overrides.wallclock_ratio ?? 1,
      samples_per_measurement: 1,
    },
    artifacts: { test_raw: "test-result.json", perf_raw: "perf-result.json" },
  };
}

test("stats: mean/stddev (Bessel)/min/max/n match hand-computed values", () => {
  // wall_clock series 2, 4, 9: mean = 15/3 = 5; sample variance =
  // ((2-5)^2 + (4-5)^2 + (9-5)^2) / (3-1) = (9 + 1 + 16) / 2 = 13.
  const runs = [
    makeRun({ repeat_index: 0, wall_clock_seconds: 2, agent_hps: 100 }),
    makeRun({ repeat_index: 1, wall_clock_seconds: 4, agent_hps: 200 }),
    makeRun({ repeat_index: 2, wall_clock_seconds: 9, agent_hps: 300 }),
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

  // agent hps series 100, 200, 300: mean = 200; sample variance =
  // (100^2 + 0 + 100^2) / 2 = 10000 => stddev = 100; median 200, MAD 100.
  assert.deepEqual(summary.performance.agent_hashes_per_second, {
    mean: 200,
    median: 200,
    stddev: 100,
    mad: 100,
    cv: 0.5,
    min: 100,
    max: 300,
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
    makeRun({ repeat_index: 0, pass_rate: 1, cost_usd: 2, throughput_ratio: 2 }),
    makeRun({
      repeat_index: 1,
      exit_reason: "infra_error",
      pass_rate: 0,
      fixtures_passed: 0,
      cost_usd: 0,
      wall_clock_seconds: 0,
      throughput_ratio: 0,
      agent_hps: 0,
    }),
    makeRun({ repeat_index: 2, pass_rate: 1, cost_usd: 4, throughput_ratio: 2 }),
  ];
  const summary = summarize(runs);
  assert.equal(summary.repeats, 3);
  assert.equal(summary.scored_repeats, 2);
  assert.equal(summary.correctness.pass_rate.mean, 1);
  assert.equal(summary.correctness.pass_rate.n, 2);
  assert.equal(summary.correctness.all_passed_count, 2);
  assert.equal(summary.run_cost.cost_usd.mean, 3);
  assert.equal(summary.performance.throughput_ratio.mean, 2);
  // The infra repeat still shows up where it belongs.
  assert.equal(summary.run_cost.exit_reasons.infra_error, 1);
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

test("all_passed_count counts only runs with pass_rate exactly 1", () => {
  const runs = [
    makeRun({ repeat_index: 0, pass_rate: 1 }),
    makeRun({ repeat_index: 1, pass_rate: 0.5 }),
    makeRun({ repeat_index: 2, pass_rate: 0.99 }),
    makeRun({ repeat_index: 3, pass_rate: 1 }),
  ];
  assert.equal(summarize(runs).correctness.all_passed_count, 2);
});

test("completion and deterministic scores are summarized separately", () => {
  const summary = summarize([
    makeRun({ repeat_index: 0, pass_rate: 0.8, completion: 80, score: 72, score_label: "geometry" }),
    makeRun({ repeat_index: 1, pass_rate: 0.9, completion: 90, score: 84, score_label: "geometry" }),
    makeRun({ repeat_index: 2, pass_rate: 1, completion: 100 }),
  ]);
  assert.equal(summary.correctness.completion.mean, 90);
  assert.equal(summary.correctness.completion.n, 3);
  assert.equal(summary.correctness.score.mean, 78);
  assert.equal(summary.correctness.score.n, 2, "only score-bearing repeats contribute to score stats");
  assert.equal(summary.correctness.score_label, "geometry");
});

test("summary.execution is copied from the head run", () => {
  const runs = [
    makeRun({ repeat_index: 0, docker_enabled: false, isolated: false }),
    makeRun({ repeat_index: 1, docker_enabled: true, isolated: true }),
  ];
  const summary = summarize(runs);
  assert.deepEqual(summary.execution, { docker_enabled: false, isolated: false });
  // Identity blocks also come from the head run.
  assert.equal(summary.run_id, runs[0]!.run_id);
  assert.deepEqual(summary.benchmark, runs[0]!.benchmark);
  assert.deepEqual(summary.harness, runs[0]!.harness);
});

test("summarize([]) throws", () => {
  assert.throws(() => summarize([]), /Cannot summarize empty runs/);
});
