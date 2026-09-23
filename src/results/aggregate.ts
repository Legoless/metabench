import type { ModelUsageBreakdown, RunResult } from "./schema.js";
import { computedCostFor, type PriceRule } from "./pricing.js";

export interface StatBlock {
  mean: number;
  // Robust center + spread, alongside mean/stddev: stochastic agents make the
  // median/MAD more trustworthy than mean/stddev for small N.
  median: number;
  stddev: number;
  mad: number; // median absolute deviation
  cv: number; // coefficient of variation (stddev / |mean|); a high value = unstable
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
  // Carried for the report's comparability lint (rows that mix these are not
  // apples-to-apples). network_* come from execution.network when present.
  execution: {
    isolated: boolean;
    network_mode?: "open" | "model-apis" | "none";
    network_enforced?: boolean;
    // DENY entries the egress gateway recorded across the run. A crippled
    // allowlist otherwise looks exactly like a weak model.
    proxy_denied?: number;
    // Any repeat where the harness did not recognise the pinned model and fell
    // back — the row is then not the model it claims to be.
    model_unrecognized?: boolean;
    // No repeat succeeded and not one token reached a model: the CLI almost
    // certainly never ran (bad credentials, immediate crash). Without this a
    // dead harness publishes a clean 0% row at $0 that reads as measurement.
    no_model_activity?: boolean;
  };
  repeats: number;
  // Repeats whose stats are included in the StatBlocks below. Excluded:
  // infra_error (orchestrator fault) and model_refusal (provider policy block,
  // never an attempt) — see UNSCORED_EXIT_REASONS. Both still count in
  // `repeats` and the exit_reasons histogram.
  scored_repeats: number;
  correctness: {
    // Completion as a 0.0–1.0 fraction across the scored repeats.
    completion: StatBlock;
    score: StatBlock;
    // Repeats that fully completed (completion === 1).
    all_passed_count: number;
  };
  run_cost: {
    wall_clock_seconds: StatBlock;
    tokens_in: StatBlock;
    tokens_out: StatBlock;
    cost_usd: StatBlock;
    // Independently computed cost (tokens × price), over the scored repeats that
    // had a priced model — comparable across harnesses, unlike cost_usd.
    computed_cost_usd: StatBlock;
    // Mean per-scored-repeat usage of each model the harness invoked. Repeats
    // without a persisted breakdown contribute their flat totals under
    // harness.model. Absent when no model is known at all.
    models?: ModelUsageSummary[];
    exit_reasons: Record<string, number>;
  };
}

export interface ModelUsageSummary {
  model: string;
  tokens_in: number;
  tokens_out: number;
  cache_read_tokens: number;
  cache_creation_tokens: number;
  cost_usd?: number;
  computed_cost_usd?: number;
}

// The repeat's per-model usage: the harness breakdown when present, else the
// flat totals attributed to the single harness.model.
export function modelBreakdownFor(r: RunResult): ModelUsageBreakdown[] {
  if (r.run_cost.models?.length) return r.run_cost.models;
  if (!r.harness.model) return [];
  const breakdown: ModelUsageBreakdown = {
    model: r.harness.model,
    tokens_in: r.run_cost.tokens_in,
    tokens_out: r.run_cost.tokens_out,
    cache_read_tokens: r.run_cost.cache_read_tokens,
    cache_creation_tokens: r.run_cost.cache_creation_tokens,
  };
  if (r.run_cost.cost_usd_available !== false) breakdown.cost_usd = r.run_cost.cost_usd;
  return [breakdown];
}

// Read-time comparable cost for one repeat. With a per-model breakdown every
// model must be priced (a partial sum would silently understate the total);
// without one, price the flat totals against harness.model. A breakdown that
// accounts for meaningfully LESS usage than the flat totals (steps the harness
// could not attribute to a model) is incomplete: fall back to the flat totals
// rather than pricing only the attributed buckets. A breakdown summing ABOVE
// the flat totals (e.g. a harness whose flat count covers only its main model,
// with subagent usage in models[]) is complete and stays priced per model.
export function computedRepeatCost(r: RunResult, rules: PriceRule[]): number | undefined {
  if (r.run_cost.usage_complete === false) return undefined;
  const models = r.run_cost.models;
  if (models?.length && !usageBreakdownIsPartial(r.run_cost)) {
    let total = 0;
    for (const m of models) {
      const c = computedCostFor(m.model, m, rules);
      if (c === undefined) return undefined;
      total += c;
    }
    return total;
  }
  return computedCostFor(
    r.harness.model,
    {
      tokens_in: r.run_cost.tokens_in,
      tokens_out: r.run_cost.tokens_out,
      cache_read_tokens: r.run_cost.cache_read_tokens,
      cache_creation_tokens: r.run_cost.cache_creation_tokens,
    },
    rules,
  );
}

function usageBreakdownIsPartial(cost: RunResult["run_cost"]): boolean {
  const models = cost.models;
  if (!models?.length) return false;
  const flatTotal =
    cost.tokens_in + cost.tokens_out + cost.cache_read_tokens + cost.cache_creation_tokens;
  if (flatTotal === 0) return false;
  const modelsTotal = models.reduce(
    (sum, m) => sum + m.tokens_in + m.tokens_out + m.cache_read_tokens + m.cache_creation_tokens,
    0,
  );
  return modelsTotal < flatTotal * 0.95;
}

// Exit reasons whose repeats are NOT a measurement of the agent's coding ability
// and are therefore excluded from every stat block. Keep in sync with the
// mirrored copy in src/results/viewer.ts (UNSCORED_EXIT_REASONS).
export const UNSCORED_EXIT_REASONS: readonly string[] = ["infra_error", "model_refusal"];

export function isScoredExitReason(reason: string): boolean {
  return !UNSCORED_EXIT_REASONS.includes(reason);
}

export function summarize(runs: RunResult[], priceRules: PriceRule[] = []): RunSummary {
  if (runs.length === 0) {
    throw new Error("Cannot summarize empty runs");
  }
  // Degenerate infra_error repeats carry orchestrator-fault zeros, and a
  // model_refusal is a provider policy block rather than a coding attempt —
  // averaging either in would deflate the agent's scores. Keep them in
  // `repeats` and the exit_reasons histogram, but compute the stat blocks over
  // scored runs only.
  const scored = runs.filter((r) => isScoredExitReason(r.run_cost.exit_reason));
  const completeUsage = scored.filter((r) => r.run_cost.usage_complete !== false);
  const head = scored[0] ?? runs[0]!;
  const models = modelSummary(completeUsage, priceRules);
  const exitReasons: Record<string, number> = {};
  for (const r of runs) {
    const reason = r.run_cost.exit_reason;
    exitReasons[reason] = (exitReasons[reason] ?? 0) + 1;
  }
  // proxy_denied is run-cumulative per repeat, so the largest value is the run
  // total rather than the sum.
  const proxyDenied = runs.reduce(
    (most, r) => Math.max(most, r.execution.network?.proxy_denied ?? 0),
    0,
  );
  const modelUnrecognized = runs.some((r) => r.harness.model_unrecognized === true);
  // A dead CLI: no tokens ever reached a model, nothing succeeded, and nothing
  // scored. All three are required — a trusted stub (echo) also spends no
  // tokens but succeeds, and a harness with no machine-readable usage (custom
  // without a usage file, grok with a truncated stream) reports zero tokens on
  // a real attempt, so flagging on tokens alone would slander a working one.
  const noModelActivity =
    runs.every(
      (r) =>
        r.run_cost.tokens_in === 0 &&
        r.run_cost.tokens_out === 0 &&
        r.correctness.completion === 0 &&
        r.run_cost.exit_reason !== "success",
    );

  return {
    schema: "metabench/summary/v1",
    run_id: head.run_id,
    benchmark: head.benchmark,
    // A repeat that died before the CLI reported its model must not relabel the
    // whole run as "<unknown>".
    harness: (scored.find((r) => r.harness.model) ?? runs.find((r) => r.harness.model) ?? head).harness,
    host: head.host,
    execution: {
      isolated: head.execution.isolated,
      ...(head.execution.network
        ? {
            network_mode: head.execution.network.mode,
            network_enforced: head.execution.network.enforced,
          }
        : {}),
      // Both were captured per repeat but never reached the summary, so a run
      // degraded by the allowlist or by a model fallback was reported as if it
      // had measured what it claimed to.
      ...(proxyDenied > 0 ? { proxy_denied: proxyDenied } : {}),
      ...(modelUnrecognized ? { model_unrecognized: true } : {}),
      ...(noModelActivity ? { no_model_activity: true } : {}),
    },
    repeats: runs.length,
    scored_repeats: scored.length,
    correctness: {
      completion: stats(scored.map((r) => r.correctness.completion)),
      score: stats(
        scored
          .map((r) => r.correctness.score)
          .filter((v): v is number => typeof v === "number"),
      ),
      all_passed_count: scored.filter((r) => r.correctness.completion === 1).length,
    },
    run_cost: {
      wall_clock_seconds: stats(scored.map((r) => r.run_cost.wall_clock_seconds)),
      tokens_in: stats(completeUsage.map((r) => r.run_cost.tokens_in)),
      tokens_out: stats(completeUsage.map((r) => r.run_cost.tokens_out)),
      cost_usd: stats(
        scored
          .filter((r) => r.run_cost.cost_usd_available !== false)
          .map((r) => r.run_cost.cost_usd),
      ),
      // Derived at aggregation time from raw tokens × the active price table —
      // computed_cost_usd is no longer persisted on each result.
      computed_cost_usd: stats(
        scored
          .map((r) => computedRepeatCost(r, priceRules))
          .filter((v): v is number => typeof v === "number"),
      ),
      ...(models.length ? { models } : {}),
      exit_reasons: exitReasons,
    },
  };
}

// Mean per-scored-repeat usage of each model across the group, sorted by model.
function modelSummary(scored: RunResult[], priceRules: PriceRule[]): ModelUsageSummary[] {
  if (scored.length === 0) return [];
  const perModel = new Map<string, ModelUsageSummary>();
  const unknownRawCostModels = new Set<string>();
  for (const r of scored) {
    for (const m of modelBreakdownFor(r)) {
      const acc = perModel.get(m.model) ?? {
        model: m.model,
        tokens_in: 0,
        tokens_out: 0,
        cache_read_tokens: 0,
        cache_creation_tokens: 0,
      };
      acc.tokens_in += m.tokens_in;
      acc.tokens_out += m.tokens_out;
      acc.cache_read_tokens += m.cache_read_tokens;
      acc.cache_creation_tokens += m.cache_creation_tokens;
      if (m.cost_usd === undefined) {
        unknownRawCostModels.add(m.model);
        delete acc.cost_usd;
      } else if (!unknownRawCostModels.has(m.model)) {
        acc.cost_usd = (acc.cost_usd ?? 0) + m.cost_usd;
      }
      perModel.set(m.model, acc);
    }
  }
  // Code-unit compare (not localeCompare): deterministic across locales and
  // identical to the viewer's Array#sort on the same names.
  const out = [...perModel.values()].sort((a, b) => (a.model < b.model ? -1 : a.model > b.model ? 1 : 0));
  for (const m of out) {
    m.tokens_in /= scored.length;
    m.tokens_out /= scored.length;
    m.cache_read_tokens /= scored.length;
    m.cache_creation_tokens /= scored.length;
    if (m.cost_usd !== undefined) m.cost_usd /= scored.length;
    const computed = computedCostFor(m.model, m, priceRules);
    if (computed !== undefined) m.computed_cost_usd = computed;
  }
  return out;
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

function stats(values: number[]): StatBlock {
  const n = values.length;
  if (n === 0) return { mean: 0, median: 0, stddev: 0, mad: 0, cv: 0, min: 0, max: 0, n: 0 };
  const mean = values.reduce((a, b) => a + b, 0) / n;
  const variance = n > 1 ? values.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1) : 0;
  const stddev = Math.sqrt(variance);
  const med = median(values);
  const mad = median(values.map((v) => Math.abs(v - med)));
  const cv = mean !== 0 ? stddev / Math.abs(mean) : 0;
  let min = values[0]!;
  let max = values[0]!;
  for (const v of values) {
    if (v < min) min = v;
    if (v > max) max = v;
  }
  return { mean, median: med, stddev, mad, cv, min, max, n };
}
