// Pure, side-effect-free planning + parsing for the opencode CLI harness
// (sst/opencode), driven by `opencode run`. opencode is config-file-driven, so
// the centerpiece is an arbitrary opencode.json written to OPENCODE_CONFIG —
// "test any configuration". Skills (SKILL.md) and the event/usage parsing live
// here too, kept pure so they are unit-tested without spawning `opencode`.
// Verified against opencode 1.17.7.
import { planSkillInstalls, parseSkillsEnv, type ClaudeCodeSkill } from "./claude-code-plugins.js";
import type { HarnessPluginProvenance } from "../results/schema.js";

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
// is always hermetic: it builds an isolated config/data home (XDG redirected) so
// the host ~/.config/opencode + ~/.local/share/opencode (incl. any stored auth)
// never bleed in — so the home is prepared for EVERY run (bare or augmented; a
// previous bug skipped this for bare runs and silently used the operator's host
// config/auth). Extensions install only when configured.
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
  return (spec.plugins ?? []).map((module) => ({
    label: `plugin ${module}`,
    args: ["plugin", module],
  }));
}

// Common provider credential env vars opencode auto-detects (auth is env-based;
// the isolated data dir holds no host credentials). Not exhaustive — opencode
// supports more — but enough for a useful fail-fast check.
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
// provider key is set, or the config defines its own provider (which may carry
// credentials via {env:…}/options). The isolated data dir never reads host auth.
export function hasOpencodeAuth(env: NodeJS.ProcessEnv, spec: OpencodeSpec | undefined): boolean {
  if (detectedProviderAuth(env).length > 0) return true;
  return Boolean(spec?.config && "provider" in spec.config);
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
  costUsd: number;
}

export interface OpencodeUsageTotals {
  tokensIn: number;
  tokensOut: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  reasoningTokens: number;
  costUsd: number;
  // Per-model buckets for steps that carry a modelID; steps without one only
  // count toward the flat totals above.
  models: OpencodeModelUsage[];
}

// Sum per-step usage across step_finish events. Each step_finish is one model
// API call carrying that call's tokens + dollar cost, so the session totals are
// the sum (verified: opencode emits one step_finish per step, cost is per-step).
export function accumulateOpencodeUsage(events: Record<string, unknown>[]): OpencodeUsageTotals {
  const totals: OpencodeUsageTotals = {
    tokensIn: 0,
    tokensOut: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    reasoningTokens: 0,
    costUsd: 0,
    models: [],
  };
  const perModel = new Map<string, OpencodeModelUsage>();
  for (const e of events) {
    if (e.type !== "step_finish") continue;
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
        costUsd: 0,
      };
      perModel.set(stepModel, bucket);
    }
    if (typeof src.cost === "number") {
      totals.costUsd += src.cost;
      if (bucket) bucket.costUsd += src.cost;
    }
    const tk = src.tokens;
    if (!isRecord(tk)) continue;
    if (typeof tk.input === "number") {
      totals.tokensIn += tk.input;
      if (bucket) bucket.tokensIn += tk.input;
    }
    if (typeof tk.output === "number") {
      totals.tokensOut += tk.output;
      if (bucket) bucket.tokensOut += tk.output;
    }
    if (typeof tk.reasoning === "number") totals.reasoningTokens += tk.reasoning;
    const cache = tk.cache;
    if (isRecord(cache)) {
      if (typeof cache.read === "number") {
        totals.cacheReadTokens += cache.read;
        if (bucket) bucket.cacheReadTokens += cache.read;
      }
      if (typeof cache.write === "number") {
        totals.cacheCreationTokens += cache.write;
        if (bucket) bucket.cacheCreationTokens += cache.write;
      }
    }
  }
  totals.models = [...perModel.values()];
  return totals;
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
  skills: { name: string; source: string }[];
}): HarnessPluginProvenance {
  const prov: HarnessPluginProvenance = {
    config_dir: args.configDir,
    marketplaces: [],
    // opencode plugins are npm modules; record the configured selectors.
    installed: (args.spec.plugins ?? []).map((id) => ({ id })),
    mcp_servers: mcpNames(args.spec.config),
    skills: args.skills,
  };
  if (args.spec.config && Object.keys(args.spec.config).length) prov.config = args.spec.config;
  return prov;
}

function mcpNames(config: Record<string, unknown> | undefined): string[] {
  const mcp = config?.mcp;
  return isRecord(mcp) ? Object.keys(mcp) : [];
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}
