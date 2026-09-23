import type { RunSummary, StatBlock } from "./aggregate.js";

// Computed cost only when it priced every repeat with complete usage
// (tokens_in.n counts exactly those). A repeat with an unpriced model drops out
// of computed_cost_usd, so a partial mean covers only the cheaper repeats and
// understates spend — fall back to the harness-reported figure instead.
export function preferredCost(summary: RunSummary): StatBlock {
  const computed = summary.run_cost.computed_cost_usd;
  return computed.n > 0 && computed.n === summary.run_cost.tokens_in.n ? computed : summary.run_cost.cost_usd;
}
