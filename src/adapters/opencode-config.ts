// Pure, side-effect-free planning + parsing for the opencode CLI harness
// (sst/opencode), driven by `opencode run`. opencode is config-file-driven, so
// the centerpiece is an arbitrary opencode.json written to OPENCODE_CONFIG —
// "test any configuration". Skills (SKILL.md) and the event/usage parsing live
// here too, kept pure so they are unit-tested without spawning `opencode`.
// Verified against opencode 1.17.7. OpenCode 2.0.32 still emits
// step_finish.part.tokens and part.cost, and omits modelID, so flat totals
// stay the comparable-cost source. OpenCode 2.4.4 keeps that shape and adds
// `retry` events whose `error` is a retried provider failure, not a fatal one.
import { planSkillInstalls, parseSkillsEnv, type ClaudeCodeSkill } from "./claude-code-plugins.js";
import {
  HARNESS_EXTENSION_PROVENANCE_SCHEMA,
  harnessConfigProvenance,
  type HarnessPluginProvenance,
  type HarnessExecutionSettings,
  HARNESS_EFFORT_LEVELS,
} from "../results/schema.js";
import { readCliOption, requireEffort } from "./effort.js";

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

export function opencodeSettings(
  spec: OpencodeSpec | undefined,
  model: string | undefined,
  extraArgs: readonly string[] | undefined,
  harness: string,
): HarnessExecutionSettings {
  const object = (value: unknown): Record<string, unknown> =>
    value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const config = spec?.config ?? {};
  const optionArgs = extraArgs?.slice(0, extraArgs.indexOf("--") < 0 ? undefined : extraArgs.indexOf("--"));
  if (config.mode !== undefined || optionArgs?.some((arg) => /^(?:--attach|--command)(?:=|$)/.test(arg) || /^-m[^=]/.test(arg))) {
    throw new Error(`Missing or invalid effort setting for ${harness}; use the managed model and agent configuration.`);
  }
  const agentName = readCliOption(extraArgs, "--agent", harness) ?? spec?.agent ?? config.default_agent ?? "build";
  const agents = object(config.agent);
  const agent = typeof agentName === "string" ? object(agents[agentName]) : {};
  if (typeof agentName !== "string" || (!Object.hasOwn(agents, agentName) && !["build", "plan"].includes(agentName)) || agent.disable === true || agent.mode === "subagent") {
    throw new Error(`Missing or invalid effort setting for ${harness}; configure a primary agent explicitly.`);
  }
  const longModel = readCliOption(extraArgs, "--model", harness);
  const shortModel = readCliOption(extraArgs, "-m", harness);
  if (longModel && shortModel && longModel !== shortModel) throw new Error(`Missing or invalid effort setting for ${harness}; ambiguous model override.`);
  const selected = longModel ?? shortModel ?? model ?? agent.model ?? config.model;
  if (typeof selected !== "string" || !selected.includes("/")) requireEffort(undefined, HARNESS_EFFORT_LEVELS, harness);
  const [providerId, ...modelParts] = (selected as string).split("/");
  const provider = object(object(config.provider)[providerId!]);
  const modelConfig = object(object(provider.models)[modelParts.join("/")]);
  const variantName = readCliOption(extraArgs, "--variant", harness) ?? (agent.model === selected ? agent.variant : undefined);
  const variants = object(modelConfig.variants);
  if (variantName !== undefined && (typeof variantName !== "string" || !Object.hasOwn(variants, variantName) || object(variants[variantName]).disabled === true)) {
    throw new Error(`Missing or invalid effort setting for ${harness}; configure the selected variant explicitly.`);
  }
  // Provider options configure the SDK client, not per-request reasoning.
  // Native agent normalization adds unknown top-level fields over agent.options.
  const layers = [object(modelConfig.options), object(agent.options), agent,
    typeof variantName === "string" ? object(variants[variantName]) : {}];
  let direct: unknown;
  let nested: unknown;
  for (const layer of layers) {
    if (Object.hasOwn(layer, "reasoningEffort")) direct = layer.reasoningEffort;
    if (Object.hasOwn(layer, "reasoning") && (!layer.reasoning || typeof layer.reasoning !== "object" || Array.isArray(layer.reasoning))) nested = undefined;
    const reasoning = object(layer.reasoning);
    if (Object.hasOwn(reasoning, "effort")) nested = reasoning.effort;
  }
  if (direct !== undefined && nested !== undefined && direct !== nested) {
    throw new Error(`Missing or invalid effort setting for ${harness}; conflicting reasoning options.`);
  }
  return { effort: requireEffort(nested ?? direct, HARNESS_EFFORT_LEVELS, harness) };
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

// Strip bulky tool_use state (e.g. multi-megabyte base64 image attachments in
// part.state.metadata) that usage, text, model, and error extractors never read.
export function compactOpencodeEvent(e: Record<string, unknown>): Record<string, unknown> {
  if (isRecord(e.part) && "state" in e.part) {
    const { state: _state, ...partRest } = e.part;
    return { ...e, part: partRest };
  }
  return e;
}

export function parseOpencodeEventLine(line: string): Record<string, unknown> | undefined {
  const t = line.trim();
  if (!t) return undefined;
  try {
    const e = JSON.parse(t);
    if (isRecord(e)) return compactOpencodeEvent(e);
  } catch {
    /* skip non-JSON line */
  }
  return undefined;
}

// Robustly parse opencode's `--format json` output, which may be a single JSON
// array document or newline-delimited JSON events.
export function parseOpencodeEvents(stdout: string): Record<string, unknown>[] {
  const text = stdout.trim();
  if (!text) return [];
  const out: Record<string, unknown>[] = [];
  if (text[0] === "[") {
    try {
      const arr = JSON.parse(text);
      if (Array.isArray(arr)) {
        for (const e of arr) if (isRecord(e)) out.push(compactOpencodeEvent(e));
      }
      return out;
    } catch {
      /* fall through to line-by-line */
    }
  }
  let start = 0;
  while (start < text.length) {
    const nl = text.indexOf("\n", start);
    const line = nl < 0 ? text.slice(start) : text.slice(start, nl);
    const parsed = parseOpencodeEventLine(line);
    if (parsed) out.push(parsed);
    if (nl < 0) break;
    start = nl + 1;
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

// OpenCode 2.4 runs subagents as background child sessions: their steps never
// reach the parent's `run --format json` stream, and neither does the title
// call. Its SQLite store (data/opencode/opencode.db) keeps running totals per
// session in session_v2, so a run's isolated store sums to the run's full spend
// (verified 2.4.4: parent + one subagent summed to `opencode stats --json` plus
// the billed title call, which stats omits; the stream carried only the
// parent's steps).
export const OPENCODE_SESSION_TOTALS_SQL =
  "SELECT parent_id, cost, tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write FROM session_v2";

export interface OpencodeSessionTotals {
  sessions: number;
  childSessions: number;
  tokensIn: number;
  tokensOut: number;
  reasoningTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  costUsd: number;
  childCostUsd: number;
}

// Undefined for no rows or any malformed row, so a schema change falls back to
// the stream instead of mixing sources.
export function summarizeOpencodeSessions(rows: unknown): OpencodeSessionTotals | undefined {
  if (!Array.isArray(rows) || rows.length === 0) return undefined;
  const totals: OpencodeSessionTotals = {
    sessions: 0,
    childSessions: 0,
    tokensIn: 0,
    tokensOut: 0,
    reasoningTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    costUsd: 0,
    childCostUsd: 0,
  };
  for (const row of rows) {
    if (!isRecord(row)) return undefined;
    const cost = usageCount(row.cost);
    const input = usageCount(row.tokens_input);
    const output = usageCount(row.tokens_output);
    const reasoning = usageCount(row.tokens_reasoning);
    const cacheRead = usageCount(row.tokens_cache_read);
    const cacheWrite = usageCount(row.tokens_cache_write);
    if (
      cost === undefined || input === undefined || output === undefined ||
      reasoning === undefined || cacheRead === undefined || cacheWrite === undefined
    ) return undefined;
    if (row.parent_id !== null && row.parent_id !== undefined && typeof row.parent_id !== "string") return undefined;
    totals.sessions += 1;
    if (typeof row.parent_id === "string" && row.parent_id !== "") {
      totals.childSessions += 1;
      totals.childCostUsd += cost;
    }
    totals.costUsd += cost;
    totals.tokensIn += input;
    totals.tokensOut += output;
    totals.reasoningTokens += reasoning;
    totals.cacheReadTokens += cacheRead;
    totals.cacheCreationTokens += cacheWrite;
  }
  return totals;
}

// The session store replaces the streamed totals only when it accounts for at
// least as much usage and cost, so a store that lost sessions cannot hide
// streamed steps. Per-model buckets come from streamed steps alone, so they are
// dropped when the store adds usage the stream never saw.
export function mergeOpencodeSessionUsage(
  stream: OpencodeUsageTotals,
  stored: OpencodeSessionTotals | undefined,
): { usage: OpencodeUsageTotals; stored?: OpencodeSessionTotals } {
  if (!stored) return { usage: stream };
  const tokens = (u: { tokensIn: number; tokensOut: number; reasoningTokens: number; cacheReadTokens: number; cacheCreationTokens: number }) =>
    u.tokensIn + u.tokensOut + u.reasoningTokens + u.cacheReadTokens + u.cacheCreationTokens;
  if (tokens(stored) < tokens(stream) || stored.costUsd + 1e-12 < stream.costUsd) return { usage: stream };
  const adds = tokens(stored) > tokens(stream) || stored.costUsd > stream.costUsd;
  return {
    usage: {
      ...stream,
      tokensIn: stored.tokensIn,
      tokensOut: stored.tokensOut,
      reasoningTokens: stored.reasoningTokens,
      cacheReadTokens: stored.cacheReadTokens,
      cacheCreationTokens: stored.cacheCreationTokens,
      costUsd: stored.costUsd,
      models: adds ? [] : stream.models,
    },
    stored,
  };
}

// True when any event signals an error (opencode surfaces these as an `error`
// event or an `error` field on a step/finish event).
export function hasOpencodeError(events: Record<string, unknown>[]): boolean {
  // A retry event carries the provider error it is retrying; a fatal failure
  // still ends in a `type: "error"` event.
  return events.some(isOpencodeErrorEvent);
}

function isOpencodeErrorEvent(e: Record<string, unknown>): boolean {
  return e.type === "error" || (e.type !== "retry" && e.error != null && e.error !== false);
}

// OpenCode 2.4 `run` reports a failure once, at exit: one `error` event, then
// exit code 1 (verified in the 2.4.4 binary). With background subagents it
// keeps waking the session for their results until no job is left, and then
// reports the first of the session's executions that did not succeed, even when
// a later execution resumed the work and ended with the final answer. Seen with
// Qwen4 35B A3B on Alibaba, twice: a request mid-run failed (400 "Failed to
// download multimodal content"), a subagent's result woke the session, and it
// went on to finish normally. Returns the errors that follow the session's last
// turn, with that turn's text, when the turn ended with `stop` and the agent did
// no work after it: only errors, retries, a `background_wait` notice (printed
// only when the job count changes) or a `step_start` whose request failed may
// follow. Otherwise undefined. An error streamed before that stop
// (older versions report errors inline) disqualifies the run, and so does a
// cancelled input request: OpenCode then returns at the next idle without
// waiting for background subagents, killing any that still run.
export function opencodeErrorsAfterFinalStop(
  events: Record<string, unknown>[],
): { errors: Record<string, unknown>[]; finalTurnText: string } | undefined {
  let stopAt = -1;
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e.type !== "step_finish") continue;
    const src = isRecord(e.part) ? e.part : e;
    if (src.reason === "stop") {
      stopAt = i;
      break;
    }
  }
  if (stopAt < 0) return undefined;
  if (events.slice(0, stopAt + 1).some(isOpencodeErrorEvent)) return undefined;
  const stopSession = firstString(events[stopAt].sessionID);
  const trailing = events.slice(stopAt + 1);
  const errors = trailing.filter((e) => e.type === "error");
  if (errors.length === 0) return undefined;
  for (const e of trailing) {
    if (!OPENCODE_IDLE_TAIL_EVENTS.has(String(e.type))) return undefined;
    const session = firstString(e.sessionID);
    if (stopSession && session && session !== stopSession) return undefined;
  }
  if (errors.some(isCancelledInputRequest)) return undefined;
  let turnStart = 0;
  for (let i = stopAt - 1; i >= 0; i--) {
    if (events[i].type === "step_start" || events[i].type === "step_finish") {
      turnStart = i + 1;
      break;
    }
  }
  return { errors, finalTurnText: extractOpencodeText(events.slice(turnStart, stopAt)) };
}

const OPENCODE_IDLE_TAIL_EVENTS = new Set(["error", "retry", "background_wait", "step_start"]);

// OpenCode 2.4 cancels a non-question form (a permission or input request a
// headless run cannot answer) with this message.
function isCancelledInputRequest(e: Record<string, unknown>): boolean {
  const err = isRecord(e.error) ? e.error : e;
  const message = firstString(err.message, e.message) ?? "";
  return message.startsWith("Cancelled a request for input");
}

// One line per ignored error for the stderr log: its type, status and message.
export function describeOpencodeError(e: Record<string, unknown>): string {
  const err = isRecord(e.error) ? e.error : e;
  const type = firstString(err.type, err.name) ?? "error";
  const message = firstString(err.message, e.message) ?? "";
  const status = usageCount(err.status);
  return [type, status === undefined ? undefined : String(status), message].filter(Boolean).join(": ");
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
