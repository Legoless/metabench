// Independent cost computation: cost = tokens × a published price table, so the
// dollar figure is consistent across harnesses (codex reports $0, opencode/claude
// report dollars in different ways). Prices are a versioned default, web-verified
// as of `BUILTIN_AS_OF`; override per run with METABENCH_PRICES_FILE (a JSON file)
// since provider prices drift. Matching is prefix-based on the normalized model id
// (provider prefix stripped), most-specific first.
import { readFileSync } from "node:fs";

export interface ModelPrice {
  input: number; // USD per 1M input (non-cached) tokens
  output: number; // USD per 1M output tokens
  cacheRead?: number; // USD per 1M cached-input read tokens (defaults to input)
  cacheWrite?: number; // USD per 1M cache-write tokens (defaults to input)
}

export interface PriceRule {
  // Lowercased prefix matched against the normalized model id (after stripping a
  // "provider/" prefix). Order most-specific first.
  match: string;
  price: ModelPrice;
}

// Verified against provider pricing pages on this date. UPDATE or override via
// METABENCH_PRICES_FILE — these WILL go stale.
export const BUILTIN_AS_OF = "2026-06-18";

// Sources: platform.claude.com/docs/.../pricing, developers.openai.com/api/docs/pricing,
// ai.google.dev/gemini-api/docs/pricing (June 2026).
export const BUILTIN_PRICES: PriceRule[] = [
  // --- Anthropic (base input / output; cache 5m-write / read) ---
  { match: "claude-fable-5", price: { input: 10, output: 50, cacheWrite: 12.5, cacheRead: 1 } },
  { match: "claude-mythos-5", price: { input: 10, output: 50, cacheWrite: 12.5, cacheRead: 1 } },
  { match: "claude-opus-4-8", price: { input: 5, output: 25, cacheWrite: 6.25, cacheRead: 0.5 } },
  { match: "claude-opus-4-7", price: { input: 5, output: 25, cacheWrite: 6.25, cacheRead: 0.5 } },
  { match: "claude-opus-4-6", price: { input: 5, output: 25, cacheWrite: 6.25, cacheRead: 0.5 } },
  { match: "claude-opus-4-5", price: { input: 5, output: 25, cacheWrite: 6.25, cacheRead: 0.5 } },
  { match: "claude-opus-4-1", price: { input: 15, output: 75, cacheWrite: 18.75, cacheRead: 1.5 } },
  { match: "claude-opus-4", price: { input: 15, output: 75, cacheWrite: 18.75, cacheRead: 1.5 } },
  { match: "claude-sonnet-4", price: { input: 3, output: 15, cacheWrite: 3.75, cacheRead: 0.3 } },
  { match: "claude-haiku-4-5", price: { input: 1, output: 5, cacheWrite: 1.25, cacheRead: 0.1 } },
  { match: "claude-haiku-3-5", price: { input: 0.8, output: 4, cacheWrite: 1, cacheRead: 0.08 } },
  // --- OpenAI (input / cached input / output) ---
  { match: "gpt-5.5-pro", price: { input: 30, output: 180 } },
  { match: "gpt-5.5", price: { input: 5, output: 30, cacheRead: 0.5 } },
  { match: "gpt-5.4-mini", price: { input: 0.75, output: 4.5, cacheRead: 0.075 } },
  { match: "gpt-5.4-nano", price: { input: 0.2, output: 1.25, cacheRead: 0.02 } },
  { match: "gpt-5.4-pro", price: { input: 30, output: 180 } },
  { match: "gpt-5.4", price: { input: 2.5, output: 15, cacheRead: 0.25 } },
  { match: "gpt-5.3-codex", price: { input: 1.75, output: 14, cacheRead: 0.175 } },
  { match: "gpt-5-codex", price: { input: 1.75, output: 14, cacheRead: 0.175 } },
  { match: "gpt-5-mini", price: { input: 0.25, output: 2, cacheRead: 0.025 } },
  { match: "gpt-5", price: { input: 1.25, output: 10, cacheRead: 0.125 } },
  // --- Google Gemini (input / output) ---
  { match: "gemini-3.1-pro", price: { input: 2, output: 12 } },
  { match: "gemini-3-pro", price: { input: 2, output: 12 } },
  { match: "gemini-3.1-flash-lite", price: { input: 0.25, output: 1.5 } },
  { match: "gemini-3.1-flash", price: { input: 0.5, output: 3 } },
  { match: "gemini-3-flash", price: { input: 0.5, output: 3 } },
];

// Normalize an id the way harnesses report it: opencode uses "provider/model"
// (and openrouter "openrouter/provider/model"); strip to the last segment.
export function normalizeModelId(modelId: string): string {
  return modelId.trim().toLowerCase().split("/").filter(Boolean).pop() ?? "";
}

export function priceFor(modelId: string | undefined, rules: PriceRule[]): ModelPrice | undefined {
  if (!modelId) return undefined;
  const id = normalizeModelId(modelId);
  if (!id) return undefined;
  for (const r of rules) {
    if (id.startsWith(r.match.toLowerCase())) return r.price;
  }
  return undefined;
}

export interface CostUsage {
  tokens_in: number; // non-cached input
  tokens_out: number;
  cache_read_tokens: number;
  cache_creation_tokens: number;
}

export function computeCost(usage: CostUsage, price: ModelPrice): number {
  const cacheRead = price.cacheRead ?? price.input;
  const cacheWrite = price.cacheWrite ?? price.input;
  const dollars =
    usage.tokens_in * price.input +
    usage.tokens_out * price.output +
    usage.cache_read_tokens * cacheRead +
    usage.cache_creation_tokens * cacheWrite;
  return dollars / 1_000_000;
}

export interface PricingTable {
  asOf: string;
  rules: PriceRule[];
  source: "table" | "file";
}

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
