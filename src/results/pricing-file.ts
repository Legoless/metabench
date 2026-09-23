// Node-only half of pricing: loads the active price table, optionally from an
// operator JSON file (METABENCH_PRICES_FILE). Kept separate from pricing.ts so
// the browser viewer can import the pure pricing helpers without pulling node:fs
// into the bundle.
import { readFileSync } from "node:fs";
import { z } from "zod";
import { BUILTIN_AS_OF, BUILTIN_PRICES, type PriceRule, type PricingTable } from "./pricing.js";

// Load the active price table: an operator JSON file (METABENCH_PRICES_FILE)
// takes precedence (its rules are checked first), else the built-in defaults.
export function loadPricingTable(env: NodeJS.ProcessEnv): PricingTable {
  const file = env.METABENCH_PRICES_FILE?.trim();
  if (!file) return { asOf: BUILTIN_AS_OF, rules: BUILTIN_PRICES, source: "table" };
  let parsed: { as_of?: string; prices?: unknown };
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    throw new Error(`[metabench] METABENCH_PRICES_FILE not readable/parseable (${file}): ${(err as Error).message}`);
  }
  const fileRules = parseFileRules(file, parsed.prices);
  // File rules first (more specific to the operator), then built-ins as fallback.
  return { asOf: parsed.as_of ?? BUILTIN_AS_OF, rules: [...fileRules, ...BUILTIN_PRICES], source: "file" };
}

// Strict: a typo'd key ("rules", "cache_read") must fail loudly rather than
// leave the override silently doing nothing while reporting source "file".
const FileRuleSchema = z
  .object({
    match: z.string().min(1),
    input: z.number().finite().nonnegative(),
    output: z.number().finite().nonnegative(),
    cacheRead: z.number().finite().nonnegative().optional(),
    cacheWrite: z.number().finite().nonnegative().optional(),
  })
  .strict();

function parseFileRules(file: string, raw: unknown): PriceRule[] {
  if (!Array.isArray(raw)) {
    throw new Error(`[metabench] METABENCH_PRICES_FILE (${file}): "prices" must be an array of {match, input, output, cacheRead?, cacheWrite?}`);
  }
  return raw.map((row, index) => {
    const parsed = FileRuleSchema.safeParse(row);
    if (!parsed.success) {
      const why = parsed.error.issues.map((i) => `${i.path.join(".") || "row"}: ${i.message}`).join("; ");
      throw new Error(`[metabench] METABENCH_PRICES_FILE (${file}): prices[${index}] is invalid (${why})`);
    }
    const { match, ...price } = parsed.data;
    return { match, price };
  });
}
