// Node-only half of pricing: loads the active price table, optionally from an
// operator JSON file (METABENCH_PRICES_FILE). Kept separate from pricing.ts so
// the browser viewer can import the pure pricing helpers without pulling node:fs
// into the bundle.
import { readFileSync } from "node:fs";
import { BUILTIN_AS_OF, BUILTIN_PRICES, type ModelPrice, type PriceRule, type PricingTable } from "./pricing.js";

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
  const fileRules = parseFileRules(parsed.prices);
  // File rules first (more specific to the operator), then built-ins as fallback.
  return { asOf: parsed.as_of ?? BUILTIN_AS_OF, rules: [...fileRules, ...BUILTIN_PRICES], source: "file" };
}

function parseFileRules(raw: unknown): PriceRule[] {
  if (!Array.isArray(raw)) return [];
  const out: PriceRule[] = [];
  for (const row of raw) {
    if (typeof row !== "object" || row === null) continue;
    const r = row as Record<string, unknown>;
    if (typeof r.match !== "string" || typeof r.input !== "number" || typeof r.output !== "number") continue;
    const price: ModelPrice = { input: r.input, output: r.output };
    if (typeof r.cacheRead === "number") price.cacheRead = r.cacheRead;
    if (typeof r.cacheWrite === "number") price.cacheWrite = r.cacheWrite;
    out.push({ match: r.match, price });
  }
  return out;
}
