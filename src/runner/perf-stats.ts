// Pure helpers for multi-sample perf measurement: the orchestrator runs each perf
// stage N times and takes the MEDIAN (robust to a noisy host), records every
// sample, and flags a measurement as unreliable when its run-to-run coefficient
// of variation is high (a strong signal of CPU contention / thermal throttling,
// especially on macOS Docker Desktop, where absolute H/s is inherently noisy).
import type { PerfResultJson } from "../results/schema.js";

export interface PerfSampleConfig {
  samples: number; // scored measurements per stage (median taken)
  warmup: number; // measurements discarded before sampling
  cpuset?: string; // --cpuset-cpus to pin perf containers to fixed cores
  cvThreshold: number; // CV above which a measurement is flagged unreliable
}

export interface AggregatedPerf extends PerfResultJson {
  cv: number; // coefficient of variation across samples (0 when <2 samples)
  unreliable: boolean; // cv > cvThreshold
}

export function perfSampleConfig(env: NodeJS.ProcessEnv): PerfSampleConfig {
  const intEnv = (k: string, d: number): number => {
    const n = Number.parseInt(env[k] ?? "", 10);
    return Number.isFinite(n) && n >= 0 ? n : d;
  };
  const cvRaw = Number.parseFloat(env.METABENCH_PERF_CV_THRESHOLD ?? "");
  const cfg: PerfSampleConfig = {
    samples: Math.max(1, intEnv("METABENCH_PERF_SAMPLES", 3)),
    warmup: intEnv("METABENCH_PERF_WARMUP", 0),
    cvThreshold: Number.isFinite(cvRaw) && cvRaw > 0 ? cvRaw : 0.1,
  };
  const cpuset = env.METABENCH_PERF_CPUSET?.trim();
  if (cpuset) cfg.cpuset = cpuset;
  return cfg;
}

export function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

export function coefficientOfVariation(xs: number[]): number {
  if (xs.length < 2) return 0;
  const mean = xs.reduce((a, b) => a + b, 0) / xs.length;
  if (mean === 0) return 0;
  const variance = xs.reduce((a, b) => a + (b - mean) ** 2, 0) / (xs.length - 1);
  return Math.sqrt(variance) / Math.abs(mean);
}

// Fold N per-measurement results into one: the median H/s is the scored number,
// all H/s samples are recorded, and high variance flags the measurement unreliable.
export function aggregatePerf(
  last: PerfResultJson,
  hpsSamples: number[],
  cvThreshold: number,
): AggregatedPerf {
  const cv = coefficientOfVariation(hpsSamples);
  return {
    ...last,
    hashes_per_second: median(hpsSamples),
    samples: hpsSamples,
    cv,
    unreliable: cv > cvThreshold,
  };
}
