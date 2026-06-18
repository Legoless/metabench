import { test } from "node:test";
import assert from "node:assert/strict";
import {
  aggregatePerf,
  coefficientOfVariation,
  median,
  perfSampleConfig,
} from "../runner/perf-stats.js";

const BASE = { hashes_per_second: 0, wall_clock_seconds: 5, threads: 1, duration_seconds: 5 };

test("median handles odd, even, and empty series", () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 3, 2]), 2.5);
  assert.equal(median([]), 0);
});

test("coefficientOfVariation is 0 for constant/short series, else stddev/mean", () => {
  assert.equal(coefficientOfVariation([10, 10, 10]), 0);
  assert.equal(coefficientOfVariation([5]), 0);
  assert.ok(Math.abs(coefficientOfVariation([100, 200, 300]) - 0.5) < 1e-9);
});

test("perfSampleConfig reads env with sane defaults", () => {
  assert.deepEqual(perfSampleConfig({}), { samples: 3, warmup: 0, cvThreshold: 0.1 });
  const cfg = perfSampleConfig({
    METABENCH_PERF_SAMPLES: "5",
    METABENCH_PERF_WARMUP: "1",
    METABENCH_PERF_CPUSET: "0-1",
    METABENCH_PERF_CV_THRESHOLD: "0.2",
  });
  assert.equal(cfg.samples, 5);
  assert.equal(cfg.warmup, 1);
  assert.equal(cfg.cpuset, "0-1");
  assert.equal(cfg.cvThreshold, 0.2);
  // A zero/garbage sample count clamps to at least 1.
  assert.equal(perfSampleConfig({ METABENCH_PERF_SAMPLES: "0" }).samples, 1);
});

test("aggregatePerf takes the median, records samples, flags high variance", () => {
  const noisy = aggregatePerf(BASE, [100, 200, 300], 0.1);
  assert.equal(noisy.hashes_per_second, 200);
  assert.deepEqual(noisy.samples, [100, 200, 300]);
  assert.equal(noisy.unreliable, true, "cv 0.5 > 0.1 threshold");

  const stable = aggregatePerf(BASE, [100, 101, 100], 0.1);
  assert.equal(stable.hashes_per_second, 100);
  assert.equal(stable.unreliable, false);
});
