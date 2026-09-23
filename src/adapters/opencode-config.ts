// Pure, side-effect-free planning + parsing for the opencode CLI harness
// (sst/opencode), driven by `opencode run`. opencode is config-file-driven, so
// the centerpiece is an arbitrary opencode.json written to OPENCODE_CONFIG —
// "test any configuration". Skills (SKILL.md) and the event/usage parsing live
// here too, kept pure so they are unit-tested without spawning `opencode`.
// Verified against opencode 1.17.7.
import { planSkillInstalls, parseSkillsEnv, type ClaudeCodeSkill } from "./claude-code-plugins.js";
import {
  HARNESS_EXTENSION_PROVENANCE_SCHEMA,
  harnessConfigProvenance,
  type HarnessPluginProvenance,
} from "../results/schema.js";

// opencode skills are the same SKILL.md-directory shape as claude/codex skills.
export type OpencodeSkill = ClaudeCodeSkill;
export { planSkillInstalls, parseSkillsEnv };

export interface OpencodeSpec {
  // Arbitrary opencode.json config object → written to OPENCODE_CONFIG. Covers
  // model, provider, mcp, agent, plugin, instructions, permissions, … — the
  // "any configuration" lever.
  config?: Record<string, unknown>;
  // Skills (SKILL.md dirs) copied into <XDG_CONFIG_HOME>/opencode/skills/<name>/.
  skills?: OpencodeSkill[];
  // npm plugin modules installed via `opencode plugin <module>` (updates config).
  plugins?: string[];
  // Default agent passed as `--agent` (also settable inside `config`).
  agent?: string;
}

export function hasOpencodeWork(spec: OpencodeSpec | undefined): boolean {
  if (!spec) return false;
  return Boolean(
    (spec.config && Object.keys(spec.config).length) ||
      spec.skills?.length ||
      spec.plugins?.length ||
      spec.agent,
  );
}

// What the one-time opencode setup must do for a given spec. The opencode harness
// is always hermetic: it builds an isolated config/data home (XDG redirected),
// optionally copying only the standard auth.json so host config never bleeds in.
// The home is prepared for EVERY run; extensions install only when configured.
export function opencodeSetupPlan(spec: OpencodeSpec | undefined): {
  prepareHome: boolean;
  installExtensions: boolean;
} {
  return { prepareHome: true, installExtensions: hasOpencodeWork(spec) };
}

export interface OpencodeSetupCommand {
  label: string;
  args: string[];
}

// `opencode plugin <module>` installs an npm plugin and records it in the config.
export function planOpencodePlugins(spec: OpencodeSpec): OpencodeSetupCommand[] {
  return (spec.plugins ?? []).map((module, index) => ({
    label: `plugin install ${index + 1}`,
    args: ["plugin", module],
  }));
}

// Common provider credential env vars opencode auto-detects. Not exhaustive, but
// enough for explicit-env precedence and a useful fail-fast check.
export const OPENCODE_PROVIDER_ENV = [
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "OPENROUTER_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_GENERATIVE_AI_API_KEY",
  "GROQ_API_KEY",
  "XAI_API_KEY",
  "MISTRAL_API_KEY",
  "DEEPSEEK_API_KEY",
  "CEREBRAS_API_KEY",
  "TOGETHER_API_KEY",
  "FIREWORKS_API_KEY",
];

export function detectedProviderAuth(env: NodeJS.ProcessEnv): string[] {
  return OPENCODE_PROVIDER_ENV.filter((k) => env[k]);
}

// True when the run can plausibly authenticate from the environment: a known
// provider key is set, or the config defines a provider that carries its own
// credential (options.apiKey, with an {env:NAME} reference resolved) or endpoint
// (options.baseURL, e.g. a local server). A provider entry that only lists
// models — like the built-in OpenRouter profile — is not auth. Stored auth is
// checked separately.
// An `{env:NAME}` apiKey counts only when NAME reaches the container: a known
// provider key, or a name the profile forwards through `authEnv`.
export function hasOpencodeAuth(
  env: NodeJS.ProcessEnv,
  spec: OpencodeSpec | undefined,
  forwarded: readonly string[] = [],
): boolean {
  if (detectedProviderAuth(env).length > 0) return true;
  const providers = spec?.config?.provider;
  if (!isRecord(providers)) return false;
  return Object.values(providers).some((provider) => {
    const options = isRecord(provider) ? provider.options : undefined;
    if (!isRecord(options)) return false;
    if (typeof options.baseURL === "string" && options.baseURL.trim()) return true;
    if (typeof options.apiKey !== "string" || !options.apiKey.trim()) return false;
    const ref = /^\{env:([^}]+)\}$/.exec(options.apiKey.trim());
    if (!ref) return true;
    const name = ref[1]!;
    return Boolean(env[name]) && (OPENCODE_PROVIDER_ENV.includes(name) || forwarded.includes(name));
  });
}

// ---- event parsing (opencode run --format json) ----

// Robustly parse opencode's `--format json` output, which may be a single JSON
// array document or newline-delimited JSON events.
export function parseOpencodeEvents(stdout: string): Record<string, unknown>[] {
  const text = stdout.trim();
  if (!text) return [];
  const out: Record<string, unknown>[] = [];
  if (text[0] === "[") {
    try {
      const arr = JSON.parse(text);
      if (Array.isArray(arr)) for (const e of arr) if (isRecord(e)) out.push(e);
      return out;
    } catch {
      /* fall through to line-by-line */
    }
  }
  for (const line of text.split("\n")) {
    const t = line.trim();
    if (!t) continue;
    try {
      const e = JSON.parse(t);
      if (isRecord(e)) out.push(e);
    } catch {
      /* skip non-JSON line */
    }
  }
  return out;
}

export interface OpencodeModelUsage {
  modelId: string;
  tokensIn: number;
  tokensOut: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  costUsd?: number;
}

export interface OpencodeUsageTotals {
  tokensIn: number;
  tokensOut: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  reasoningTokens: number;
  costUsd: number;
  usageComplete: boolean;
  costUsdAvailable: boolean;
  // Per-model buckets for steps that carry a modelID; steps without one only
  // count toward the flat totals above.
  models: OpencodeModelUsage[];
}

// Sum per-step usage across step_finish events. Each step_finish is one model
// API call carrying that call's tokens and, when available, dollar cost, so the
// session totals are the sum (verified: opencode emits one per step).
export function accumulateOpencodeUsage(events: Record<string, unknown>[]): OpencodeUsageTotals {
  const totals: OpencodeUsageTotals = {
    tokensIn: 0,
    tokensOut: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    reasoningTokens: 0,
    costUsd: 0,
    usageComplete: false,
    costUsdAvailable: false,
    models: [],
  };
  const perModel = new Map<string, OpencodeModelUsage>();
  const unknownModelCosts = new Set<string>();
  let stepFinishSeen = false;
  let usageComplete = true;
  let costUsdAvailable = true;
  for (const e of events) {
    if (e.type !== "step_finish") continue;
    stepFinishSeen = true;
    // opencode nests cost/tokens under the event's `part` (verified 1.17.7);
    // tolerate a top-level shape too in case a future version flattens it.
    const src = isRecord(e.part) ? e.part : e;
    const stepModel = firstString(src.modelID, e.modelID);
    let bucket: OpencodeModelUsage | undefined;
    if (stepModel) {
      bucket = perModel.get(stepModel) ?? {
        modelId: stepModel,
        tokensIn: 0,
        tokensOut: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
      };
      perModel.set(stepModel, bucket);
    }
    const stepCost = usageCount(src.cost);
    if (stepCost === undefined) {
      costUsdAvailable = false;
      if (stepModel) unknownModelCosts.add(stepModel);
      if (bucket) delete bucket.costUsd;
    } else {
      totals.costUsd += stepCost;
      if (bucket && !unknownModelCosts.has(bucket.modelId)) {
        bucket.costUsd = (bucket.costUsd ?? 0) + stepCost;
      }
    }
    const tk = src.tokens;
    if (!isRecord(tk)) {
      usageComplete = false;
      continue;
    }
    const input = usageCount(tk.input);
    const output = usageCount(tk.output);
    if (input === undefined || output === undefined) usageComplete = false;
    if (input !== undefined) {
      totals.tokensIn += input;
      if (bucket) bucket.tokensIn += input;
    }
    if (output !== undefined) {
      totals.tokensOut += output;
      if (bucket) bucket.tokensOut += output;
    }
    const reasoning = usageCount(tk.reasoning);
    if (reasoning !== undefined) totals.reasoningTokens += reasoning;
    const cache = tk.cache;
    const cacheRecord = isRecord(cache) && !Array.isArray(cache) ? cache : undefined;
    if (Object.prototype.hasOwnProperty.call(tk, "cache") && !cacheRecord) {
      usageComplete = false;
    } else if (cacheRecord) {
      if (
        !optionalUsageCountValid(cacheRecord, "read") ||
        !optionalUsageCountValid(cacheRecord, "write")
      ) {
        usageComplete = false;
      }
      const cacheRead = usageCount(cacheRecord.read);
      if (cacheRead !== undefined) {
        totals.cacheReadTokens += cacheRead;
        if (bucket) bucket.cacheReadTokens += cacheRead;
      }
      const cacheCreation = usageCount(cacheRecord.write);
      if (cacheCreation !== undefined) {
        totals.cacheCreationTokens += cacheCreation;
        if (bucket) bucket.cacheCreationTokens += cacheCreation;
      }
    }
  }
  totals.usageComplete = stepFinishSeen && usageComplete;
  totals.costUsdAvailable = stepFinishSeen && costUsdAvailable;
  totals.models = [...perModel.values()];
  return totals;
}

function usageCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function optionalUsageCountValid(record: Record<string, unknown>, key: string): boolean {
  return !Object.prototype.hasOwnProperty.call(record, key) || usageCount(record[key]) !== undefined;
}

function firstString(...values: unknown[]): string | undefined {
  for (const v of values) {
    if (typeof v === "string" && v) return v;
  }
  return undefined;
}

// The agent's textual output, concatenated from `text` events (defensive about
// the exact field name across opencode versions).
export function extractOpencodeText(events: Record<string, unknown>[]): string {
  const parts: string[] = [];
  for (const e of events) {
    if (e.type !== "text") continue;
    const candidate =
      typeof e.text === "string"
        ? e.text
        : isRecord(e.part) && typeof e.part.text === "string"
          ? e.part.text
          : typeof e.content === "string"
            ? e.content
            : undefined;
    if (candidate) parts.push(candidate);
  }
  return parts.join("").trim();
}

// True when any event signals an error (opencode surfaces these as an `error`
// event or an `error` field on a step/finish event).
export function hasOpencodeError(events: Record<string, unknown>[]): boolean {
  return events.some((e) => e.type === "error" || (e.error != null && e.error !== false));
}

export function buildOpencodeProvenance(args: {
  configDir: string;
  spec: OpencodeSpec;
  skills: HarnessPluginProvenance["skills"];
}): HarnessPluginProvenance {
  const prov: HarnessPluginProvenance = {
    schema: HARNESS_EXTENSION_PROVENANCE_SCHEMA,
    marketplaces: [],
    // opencode plugins are npm modules; record the configured selectors.
    installed: (args.spec.plugins ?? []).map((id) => ({ id })),
    mcp_servers: mcpNames(args.spec.config),
    skills: args.skills,
    ...harnessConfigProvenance(args.spec.config),
  };
  return prov;
}

function mcpNames(config: Record<string, unknown> | undefined): string[] {
  const mcp = config?.mcp;
  return isRecord(mcp) ? Object.keys(mcp) : [];
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}
