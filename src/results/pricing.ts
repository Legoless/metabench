// Independent cost computation: cost = tokens × a published price table, so the
// dollar figure is consistent across harnesses (codex reports $0, opencode/claude
// report dollars in different ways). Prices are a versioned default, web-verified
// as of `BUILTIN_AS_OF`; override per run with METABENCH_PRICES_FILE (a JSON file)
// since provider prices drift. Matching is prefix-based on the normalized model id
// (provider prefix stripped), most-specific first.
//
// Browser-safe: the report viewer imports the built-in table and the pure
// pricing helpers. The METABENCH_PRICES_FILE loader lives in pricing-file.ts so
// node:fs never reaches the bundle.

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

// Last table update; newer per-model verification dates are noted below.
// UPDATE or override via METABENCH_PRICES_FILE — these WILL go stale.
export const BUILTIN_AS_OF = "2026-12-28";

// Sources: platform.claude.com/docs/.../pricing, developers.openai.com/api/docs/pricing,
// ai.google.dev/gemini-api/docs/pricing, www.kimi.com/blog/kimi-k3, docs.x.ai/developers/pricing
// (September 2026), dev.meta.ai/docs/pricing-rate-limits (October 2026).
export const BUILTIN_PRICES: PriceRule[] = [
  // --- Anthropic (base input / output; cache 5m-write / read) ---
  // Fable 5.2 standard rates verified 2026-11-09:
  // https://platform.claude.com/docs/en/models/fable-5-2/overview (cache read is 0.025x input;
  // totals cannot infer US-only inference_geo, Fast, Batch or 1h-write rates).
  // Fable/Mythos 5.1 and 5.2 must precede the 5 prefix: ids start with "claude-fable-5".
  { match: "claude-fable-5-2", price: { input: 8, output: 40, cacheWrite: 10, cacheRead: 0.2 } },
  { match: "claude-fable-5-1", price: { input: 10, output: 50, cacheWrite: 12.5, cacheRead: 0.25 } },
  { match: "claude-mythos-5-1", price: { input: 10, output: 50, cacheWrite: 12.5, cacheRead: 0.25 } },
  { match: "claude-fable-5", price: { input: 10, output: 50, cacheWrite: 12.5, cacheRead: 1 } },
  { match: "claude-mythos-5", price: { input: 10, output: 50, cacheWrite: 12.5, cacheRead: 1 } },
  // Opus/Sonnet 5.6 standard rates verified 2026-12-21:
  // https://platform.claude.com/docs/en/models/opus-5-6/overview
  // https://platform.claude.com/docs/en/models/sonnet-5-6/overview (cache reads are 0.05x input;
  // totals cannot infer US-only inference_geo, Fast, Batch or 1h-write rates).
  // Opus 5.5 and 5.6 must precede the opus-5 prefix: ids start with "claude-opus-5".
  { match: "claude-opus-5-6", price: { input: 4, output: 20, cacheWrite: 5, cacheRead: 0.2 } },
  { match: "claude-opus-5-5", price: { input: 4, output: 20, cacheWrite: 5, cacheRead: 0.2 } },
  { match: "claude-opus-5", price: { input: 5, output: 25, cacheWrite: 6.25, cacheRead: 0.5 } },
  { match: "claude-opus-4-8", price: { input: 5, output: 25, cacheWrite: 6.25, cacheRead: 0.5 } },
  { match: "claude-opus-4-7", price: { input: 5, output: 25, cacheWrite: 6.25, cacheRead: 0.5 } },
  { match: "claude-opus-4-6", price: { input: 5, output: 25, cacheWrite: 6.25, cacheRead: 0.5 } },
  { match: "claude-opus-4-5", price: { input: 5, output: 25, cacheWrite: 6.25, cacheRead: 0.5 } },
  { match: "claude-opus-4-1", price: { input: 15, output: 75, cacheWrite: 18.75, cacheRead: 1.5 } },
  { match: "claude-opus-4", price: { input: 15, output: 75, cacheWrite: 18.75, cacheRead: 1.5 } },
  // Verified 2026-10-08: https://platform.claude.com/docs/en/models/sonnet-5-5/overview
  // Sonnet 5.5 cache reads differ from Sonnet 5; keep the specific rule first.
  { match: "claude-sonnet-5-6", price: { input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.1 } },
  { match: "claude-sonnet-5-5", price: { input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.1 } },
  { match: "claude-sonnet-5", price: { input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.2 } },
  { match: "claude-sonnet-4", price: { input: 3, output: 15, cacheWrite: 3.75, cacheRead: 0.3 } },
  // Verified 2026-10-08: https://platform.claude.com/docs/en/models/haiku-5-5/overview
  // Base rates apply through 100K prompt tokens; totals cannot infer per-request
  // 5x long-context premiums or the optional 1h cache-write rate.
  { match: "claude-haiku-5-5", price: { input: 0.1, output: 0.5, cacheWrite: 0.125, cacheRead: 0.01 } },
  { match: "claude-haiku-4-5", price: { input: 1, output: 5, cacheWrite: 1.25, cacheRead: 0.1 } },
  // --- OpenAI (input / cached input / output) ---
  // GPT 6.3 Astra Standard short-context rates verified 2026-12-13:
  // https://developers.openai.com/api/docs/models/gpt-6.3-astra
  // Totals cannot infer long-context/Fast/Batch/Flex/regional premiums or 12h writes.
  { match: "gpt-6.3-astra", price: { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10 } },
  // GPT 6.2 Standard short-context rates verified 2026-11-18:
  // https://developers.openai.com/api/docs/models/gpt-6.2-sol
  // https://developers.openai.com/api/docs/models/gpt-6.2-astra
  // Totals cannot infer >272K per-request premiums, Fast/Batch/Flex rates or 12h writes.
  { match: "gpt-6.2-sol", price: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 } },
  { match: "gpt-6.2-astra", price: { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10 } },
  // Terra Standard short-context rates verified 2026-10-27:
  // https://developers.openai.com/api/docs/models/gpt-6.1-terra
  // Totals cannot infer long-context/Fast/Batch/Flex/regional premiums or 12h writes.
  { match: "gpt-6.1-terra", price: { input: 1, output: 5, cacheRead: 0.05, cacheWrite: 1.25 } },
  // Sol Standard short-context rates verified 2026-10-03:
  // https://developers.openai.com/api/docs/pricing (totals cannot infer long-context/Fast rates).
  { match: "gpt-6.1-sol", price: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 } },
  // Luna Standard base rates verified 2026-10-08:
  // https://developers.openai.com/api/docs/models/gpt-6-luna
  // Totals cannot infer >272K per-request premiums, Fast, Flex or Batch rates.
  { match: "gpt-6-luna", price: { input: 0.1, output: 0.5, cacheWrite: 0.125, cacheRead: 0.01 } },
  // Astra must precede any future gpt-6 prefix.
  { match: "gpt-6-astra", price: { input: 10, output: 50, cacheWrite: 12.5, cacheRead: 1 } },
  { match: "gpt-5.6-sol", price: { input: 5, output: 30, cacheRead: 0.5, cacheWrite: 6.25 } },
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
  // --- xAI Grok (short-context input / cached input / output; docs.x.ai) ---
  // Grok 5 Beta promotional rates (list price is twice this) verified 2026-12-31:
  // https://docs.grok.com/developers/pricing.md. Totals cannot infer the 2x
  // per-request premium at 256K+ prompt tokens.
  { match: "grok-5-beta", price: { input: 1, output: 3, cacheRead: 0.1 } },
  { match: "grok-4.6", price: { input: 2, output: 6, cacheRead: 0.5 } },
  { match: "grok-4.5", price: { input: 2, output: 6, cacheRead: 0.3 } },
  { match: "grok-4.3", price: { input: 1.25, output: 2.5, cacheRead: 0.2 } },
  { match: "grok-4.20", price: { input: 1.25, output: 2.5, cacheRead: 0.2 } },
  { match: "grok-code-fast", price: { input: 0.2, output: 1.5, cacheRead: 0.05 } },
  { match: "grok-build", price: { input: 0.2, output: 1.5, cacheRead: 0.05 } },
  // --- Meta Muse (input / cached input / output) verified 2026-10-12 ---
  // https://dev.meta.ai/docs/pricing-rate-limits (no cache-write price, no
  // long-context premium). Contributor tiers must precede their base prefix.
  // muse-wonder-full-1.0 is Muse Code subscription-only with no published
  // per-token price; it is priced at Muse Wonder's API rates as an API-equivalent
  // estimate, the way subscription Codex runs are priced at their API rates.
  { match: "muse-wonder-full-1.0", price: { input: 4, output: 20, cacheRead: 0.2 } },
  { match: "muse-wonder-1.0", price: { input: 4, output: 20, cacheRead: 0.2 } },
  { match: "muse-spark-1.3-contributor", price: { input: 0.1, output: 0.2, cacheRead: 0.002 } },
  { match: "muse-spark-1.2-contributor", price: { input: 0.1, output: 0.2, cacheRead: 0.002 } },
  { match: "muse-spark-1.3", price: { input: 1.25, output: 4.25, cacheRead: 0.15 } },
  { match: "muse-spark-1.2", price: { input: 1.25, output: 4.25, cacheRead: 0.15 } },
  { match: "muse-spark-1.1", price: { input: 1.25, output: 4.25, cacheRead: 0.15 } },
  // --- Kimi (cache-miss input / cache-hit input / output) ---
  // K3.1 Pro rates verified 2026-10-23: https://platform.kimi.ai/docs/pricing/chat
  // Cache writes use the default 5m TTL; keep Highspeed before the Pro prefix.
  { match: "kimi-k3.1-pro-highspeed", price: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 4 } },
  { match: "k3.1-pro-highspeed", price: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 4 } },
  { match: "kimi-k3.1-pro", price: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2 } },
  { match: "k3.1-pro", price: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2 } },
  // K3.2 Flash rates verified 2026-12-28 at the same page (flat across the 1M context).
  { match: "kimi-k3.2-flash", price: { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0.3 } },
  { match: "k3.2-flash", price: { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0.3 } },
  { match: "kimi-k3", price: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3 } },
  { match: "k3", price: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3 } },
  // --- DeepSeek (reference off-peak rates re-verified 2026-12-14 for 1214) ---
  // https://api-docs.deepseek.com/quick_start/pricing
  // The official API id deepseek-flash is DeepSeek-V4.1-Flash (currently 1214).
  // Comparable cost uses the off-peak rate across harnesses; peak is double and
  // is not reconstructed, nor are OpenRouter's varying upstream-provider charges.
  { match: "deepseek-v4.1-flash", price: { input: 0.15, output: 0.6, cacheRead: 0.003 } },
  { match: "deepseek-flash", price: { input: 0.15, output: 0.6, cacheRead: 0.003 } },
  // --- Qwen (Alibaba Model Studio Singapore international rates verified 2026-11-16) ---
  // https://www.alibabacloud.com/help/en/model-studio/model-pricing: $1.50 input /
  // $4.50 output / $0.075 cache read / $1.875 5m cache write. Other regions list
  // lower rates; OpenRouter forwards the Singapore price.
  { match: "qwen4-max", price: { input: 1.5, output: 4.5, cacheRead: 0.075, cacheWrite: 1.875 } },
  // Qwen4-35B-A3B (open-weight MoE) Singapore international rates verified 2026-12-04 at
  // https://www.alibabacloud.com/help/en/model-studio/qwen4-35b-a3b: $0.06 input /
  // $0.36 output / $0.003 cache read / $0.075 5m cache write, one context tier and
  // no thinking split. OpenRouter's Alibaba endpoint and Featherless's bf16 endpoint
  // (the two harnesses pin one each) list the same price; most other OpenRouter
  // endpoints are cheaper third-party fp8/fp4 builds.
  { match: "qwen4-35b-a3b", price: { input: 0.06, output: 0.36, cacheRead: 0.003, cacheWrite: 0.075 } },
  // --- MiniMax (official pay-as-you-go rates verified 2026-12-04) ---
  // https://platform.minimax.io/docs/pricing/overview: MiniMax M4 $0.80 input /
  // $3.10 output / $0.05 cache read, no context tiers and no separate cache-write
  // rate (a cache miss is billed as input). OpenRouter forwards the same price.
  // Any later minimax-m4 variant (e.g. a Flash) must precede this prefix.
  { match: "minimax-m4", price: { input: 0.8, output: 3.1, cacheRead: 0.05 } },
  // --- Google Gemini (input / output) ---
  // gemini-4-carbon and gemini-4-argon verified 2026-11-12 at
  // https://ai.google.dev/gemini-api/docs/pricing. Introductory rates run through
  // 2026-11-30, then become $4 / $20 / $0.20 cached from 2026-12-01. Carbon cache
  // is implicit only. Antigravity CLI runs use subscription quota and are priced
  // at the API rate as an API-equivalent estimate, like muse-wonder-full-1.0.
  // gemini-4-hydrogen Standard rates verified 2026-11-12 at the same page:
  // $1.50 input / $7.50 output / $0.075 cached, implicit cache only.
  // gemini-4-neon Standard rates verified 2026-11-18 at the same page:
  // $3.00 input / $15.00 output / $0.15 cached, implicit cache only.
  // gemini-4-helium Standard rates verified 2026-12-20 at the same page:
  // $1.50 input / $7.50 output / $0.075 cached, implicit cache only.
  // gemini-helium remains a priced alias of gemini-4-helium.
  // Gemini 4 models must precede any broader gemini-4 prefix.
  { match: "gemini-4-carbon", price: { input: 2, output: 10, cacheRead: 0.1 } },
  { match: "gemini-4-argon", price: { input: 2, output: 10, cacheRead: 0.1 } },
  { match: "gemini-4-neon", price: { input: 3, output: 15, cacheRead: 0.15 } },
  { match: "gemini-4-hydrogen", price: { input: 1.5, output: 7.5, cacheRead: 0.075 } },
  { match: "gemini-4-helium", price: { input: 1.5, output: 7.5, cacheRead: 0.075 } },
  { match: "gemini-helium", price: { input: 1.5, output: 7.5, cacheRead: 0.075 } },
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

// Read-time cross-harness cost: price the raw tokens against the active table.
// Returns undefined for unpriced/unknown models (consumers fall back to cost_usd).
export function computedCostFor(
  model: string | undefined,
  usage: CostUsage,
  rules: PriceRule[],
): number | undefined {
  const price = priceFor(model, rules);
  return price ? computeCost(usage, price) : undefined;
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
