import type { RunSummary, StatBlock } from "./aggregate.js";

export function preferredCost(summary: RunSummary): StatBlock {
  return summary.run_cost.computed_cost_usd.n > 0
    ? summary.run_cost.computed_cost_usd
    : summary.run_cost.cost_usd;
}
