import type { RunResult } from "./schema.js";

export interface StatBlock {
  mean: number;
  stddev: number;
  min: number;
  max: number;
  n: number;
}

export interface RunSummary {
  schema: "metabench/summary/v1";
  run_id: string;
  benchmark: RunResult["benchmark"];
  harness: RunResult["harness"];
  host: RunResult["host"];
  execution: { docker_enabled: boolean; isolated: boolean };
  repeats: number;
  // Repeats whose stats are included in the StatBlocks below — infra_error
  // repeats are orchestrator faults, not agent performance, and are excluded
  // (they still count in `repeats` and the exit_reasons histogram).
  scored_repeats: number;
  correctness: {
    pass_rate: StatBlock;
    fixtures_passed: StatBlock;
    all_passed_count: number;
  };
  run_cost: {
    wall_clock_seconds: StatBlock;
    tokens_in: StatBlock;
    tokens_out: StatBlock;
    cost_usd: StatBlock;
    exit_reasons: Record<string, number>;
  };
  performance: {
    agent_hashes_per_second: StatBlock;
    reference_hashes_per_second: StatBlock;
    throughput_ratio: StatBlock;
    wallclock_ratio: StatBlock;
  };
}

export function summarize(runs: RunResult[]): RunSummary {
  if (runs.length === 0) {
    throw new Error("Cannot summarize empty runs");
  }
  // Degenerate infra_error repeats carry orchestrator-fault zeros — averaging
  // them in would deflate the agent's scores. Keep them in `repeats` and the
  // exit_reasons histogram, but compute the stat blocks over scored runs only.
  const scored = runs.filter((r) => r.run_cost.exit_reason !== "infra_error");
  const head = scored[0] ?? runs[0]!;
  const exitReasons: Record<string, number> = {};
  for (const r of runs) {
    const reason = r.run_cost.exit_reason;
    exitReasons[reason] = (exitReasons[reason] ?? 0) + 1;
  }

  return {
    schema: "metabench/summary/v1",
    run_id: head.run_id,
    benchmark: head.benchmark,
    harness: head.harness,
    host: head.host,
    execution: {
      docker_enabled: head.execution.docker_enabled,
      isolated: head.execution.isolated,
    },
    repeats: runs.length,
    scored_repeats: scored.length,
    correctness: {
      pass_rate: stats(scored.map((r) => r.correctness.pass_rate)),
      fixtures_passed: stats(scored.map((r) => r.correctness.fixtures_passed)),
      all_passed_count: scored.filter((r) => r.correctness.pass_rate === 1).length,
    },
    run_cost: {
      wall_clock_seconds: stats(scored.map((r) => r.run_cost.wall_clock_seconds)),
      tokens_in: stats(scored.map((r) => r.run_cost.tokens_in)),
      tokens_out: stats(scored.map((r) => r.run_cost.tokens_out)),
      cost_usd: stats(scored.map((r) => r.run_cost.cost_usd)),
      exit_reasons: exitReasons,
    },
    performance: {
      agent_hashes_per_second: stats(scored.map((r) => r.performance.agent.hashes_per_second)),
      reference_hashes_per_second: stats(scored.map((r) => r.performance.reference.hashes_per_second)),
      throughput_ratio: stats(scored.map((r) => r.performance.throughput_ratio)),
      wallclock_ratio: stats(scored.map((r) => r.performance.wallclock_ratio)),
    },
  };
}

function stats(values: number[]): StatBlock {
  const n = values.length;
  if (n === 0) return { mean: 0, stddev: 0, min: 0, max: 0, n: 0 };
  const mean = values.reduce((a, b) => a + b, 0) / n;
  const variance = n > 1 ? values.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1) : 0;
  const stddev = Math.sqrt(variance);
  let min = values[0]!;
  let max = values[0]!;
  for (const v of values) {
    if (v < min) min = v;
    if (v > max) max = v;
  }
  return { mean, stddev, min, max, n };
}
