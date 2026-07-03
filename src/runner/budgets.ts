import type { AdapterBudgets } from "../adapters/types.js";
import type { BenchmarkManifest } from "../benchmarks/manifest.js";

export function budgetsFromManifest(m: BenchmarkManifest): AdapterBudgets {
  const b = m.budgets;
  const out: AdapterBudgets = {};
  if (b.wall_clock_seconds !== undefined) out.wallClockSeconds = b.wall_clock_seconds;
  if (b.tokens_in !== undefined) out.tokensIn = b.tokens_in;
  if (b.tokens_out !== undefined) out.tokensOut = b.tokens_out;
  if (b.cost_usd !== undefined) out.costUsd = b.cost_usd;
  return out;
}
