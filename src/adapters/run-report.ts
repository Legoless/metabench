import { z } from "zod";
import type { AdapterModelUsage } from "./types.js";

// The custom-harness usage API. Metabench exports $METABENCH_RUN_REPORT (a path
// under the agent workspace) to the harness container; a script baked into the
// harness image may compute token usage from its CLI's own logs and write this
// JSON there. After the run Metabench validates the file, reports the counts
// like any built-in harness (tagged usage_source "run_report"), and
// removes it so it never reaches the workspace diff or Room B grading.
//
// {
//   "models": [
//     { "model": "gpt-5.5", "input_tokens": 1200, "output_tokens": 300,
//       "cache_read_tokens": 0, "cache_creation_tokens": 0, "cost_usd": 0.05 }
//   ]
// }
export const RUN_REPORT_BASENAME = ".metabench-run-report.json";

const RunReportModelSchema = z.object({
  model: z.string().min(1),
  input_tokens: z.number().finite().nonnegative(),
  output_tokens: z.number().finite().nonnegative(),
  cache_read_tokens: z.number().finite().nonnegative().default(0),
  cache_creation_tokens: z.number().finite().nonnegative().default(0),
  cost_usd: z.number().finite().nonnegative().optional(),
});

export const RunReportSchema = z.object({
  // One entry per model the harness invoked; input_tokens is non-cached input.
  // The run's total cost is the sum of the per-model cost_usd figures.
  models: z.array(RunReportModelSchema).min(1),
});

export interface ParsedRunReport {
  models: AdapterModelUsage[];
  tokensIn: number;
  tokensOut: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  costUsd: number;
}

// Parse + validate a usage file. Throws with a readable message on bad JSON or
// a contract violation; the caller decides whether that fails the run.
export function parseRunReport(text: string): ParsedRunReport {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw new Error(`run report is not valid JSON: ${(e as Error).message}`);
  }
  const parsed = RunReportSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `${i.path.join(".") || "<root>"}: ${i.message}`)
      .join("; ");
    throw new Error(`run report violates the contract: ${issues}`);
  }
  const models: AdapterModelUsage[] = parsed.data.models.map((m) => ({
    modelId: m.model,
    tokensIn: m.input_tokens,
    tokensOut: m.output_tokens,
    cacheReadTokens: m.cache_read_tokens,
    cacheCreationTokens: m.cache_creation_tokens,
    ...(m.cost_usd === undefined ? {} : { costUsd: m.cost_usd }),
  }));
  return {
    models,
    tokensIn: sum(models, (m) => m.tokensIn),
    tokensOut: sum(models, (m) => m.tokensOut),
    cacheReadTokens: sum(models, (m) => m.cacheReadTokens),
    cacheCreationTokens: sum(models, (m) => m.cacheCreationTokens),
    costUsd: sum(models, (m) => m.costUsd ?? 0),
  };
}

function sum(models: AdapterModelUsage[], pick: (m: AdapterModelUsage) => number): number {
  return models.reduce((acc, m) => acc + pick(m), 0);
}
