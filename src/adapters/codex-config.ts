// Pure, side-effect-free planning for the Codex CLI harness: maps a
// CodexExtensionSpec to the ordered `codex` invocations that build an isolated
// CODEX_HOME, plus auth/config/provenance helpers. Mirrors claude-code-plugins.ts
// (plan, then execute) so command construction is unit-tested without spawning
// `codex`. Verified against codex-cli 0.139.0.
//
// Surfaces (all installed into an isolated CODEX_HOME, never the host ~/.codex):
//   * plugins   — `codex plugin marketplace add <src>` + `codex plugin add p@m`
//   * mcp       — `codex mcp add <name> (--url <url> | -- <cmd...>)`
//   * skills    — SKILL.md dirs copied into <CODEX_HOME>/skills/<name>/ (adapter)
//   * config    — TOML overrides applied to `codex exec` as `-c key=value`
import { planSkillInstalls, parseSkillsEnv, type ClaudeCodeSkill } from "./claude-code-plugins.js";
import type { HarnessPluginProvenance } from "../results/schema.js";

// A Codex skill is the same SKILL.md-directory shape as a Claude Code skill.
export type CodexSkill = ClaudeCodeSkill;
// Skill dir layout + env parsing are identical across CLIs, so reuse them.
export { planSkillInstalls, parseSkillsEnv };

export interface CodexMcpServer {
  name: string;
  // stdio transport: command + args codex launches after the `--` delimiter.
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  // streamable HTTP transport uses url (+ optional bearer-token env var) instead.
  url?: string;
  bearerTokenEnvVar?: string;
}

export interface CodexExtensionSpec {
  // Plugin marketplaces to add — a local path, "owner/repo[@ref]", or git URL.
  marketplaces?: string[];
  // Plugins to install — "plugin@marketplace" (or "plugin" if one marketplace).
  plugins?: string[];
  // MCP servers to register into the isolated CODEX_HOME config.toml.
  mcpServers?: CodexMcpServer[];
  // Skills (SKILL.md dirs) copied into <CODEX_HOME>/skills/.
  skills?: CodexSkill[];
  // TOML config overrides applied to the run via `codex exec -c key=value`
  // (e.g. { "model_reasoning_effort": "high" }).
  config?: Record<string, string>;
}

export interface CodexSetupCommand {
  // Human label for progress logging / error messages.
  label: string;
  // Args passed to the `codex` binary (the binary is prepended by the caller).
  args: string[];
}

export function hasCodexWork(spec: CodexExtensionSpec | undefined): boolean {
  if (!spec) return false;
  return Boolean(
    spec.marketplaces?.length ||
      spec.plugins?.length ||
      spec.mcpServers?.length ||
      spec.skills?.length ||
      (spec.config && Object.keys(spec.config).length),
  );
}

// What the one-time codex setup must do for a given spec. The codex harness is
// always hermetic: it builds an isolated CODEX_HOME seeded from env auth and
// NEVER reads the host ~/.codex — so the home is prepared for EVERY run (bare or
// augmented, host or containerized; a previous bug skipped this for bare host
// runs and silently fell back to the operator's ~/.codex). Extensions are only
// *installed* when the spec actually defines work.
export function codexSetupPlan(spec: CodexExtensionSpec | undefined): {
  prepareHome: boolean;
  installExtensions: boolean;
} {
  return { prepareHome: true, installExtensions: hasCodexWork(spec) };
}

// Ordered `codex` invocations that install the spec into an isolated CODEX_HOME
// (all run with CODEX_HOME set to that dir). Marketplaces precede the plugins
// that reference them; MCP servers come last. Skills are a filesystem copy
// (done by the adapter) and config is applied at run time, so neither appears here.
export function planCodexSetup(spec: CodexExtensionSpec): CodexSetupCommand[] {
  const cmds: CodexSetupCommand[] = [];
  for (const source of spec.marketplaces ?? []) {
    cmds.push({ label: `plugin marketplace add ${source}`, args: ["plugin", "marketplace", "add", source] });
  }
  for (const plugin of spec.plugins ?? []) {
    cmds.push({ label: `plugin add ${plugin}`, args: ["plugin", "add", plugin] });
  }
  for (const mcp of spec.mcpServers ?? []) {
    cmds.push({ label: `mcp add ${mcp.name}`, args: mcpAddArgs(mcp) });
  }
  return cmds;
}

// Build `codex mcp add` argv. HTTP servers take --url (+ optional bearer token
// env var); stdio servers take a command + args after the `--` delimiter, with
// env via repeated --env KEY=VALUE (mirrors codex's documented forms).
function mcpAddArgs(mcp: CodexMcpServer): string[] {
  if (mcp.url) {
    const args = ["mcp", "add", mcp.name, "--url", mcp.url];
    if (mcp.bearerTokenEnvVar) args.push("--bearer-token-env-var", mcp.bearerTokenEnvVar);
    return args;
  }
  if (!mcp.command) {
    throw new Error(`[codex] MCP server "${mcp.name}" has neither a url nor a command`);
  }
  const args = ["mcp", "add", mcp.name];
  for (const [k, v] of Object.entries(mcp.env ?? {})) args.push("--env", `${k}=${v}`);
  args.push("--", mcp.command, ...(mcp.args ?? []));
  return args;
}

// `-c key=value` overrides for `codex exec` (values are TOML; codex parses each
// and falls back to a literal string if it does not parse).
export function codexConfigArgs(config: Record<string, string> | undefined): string[] {
  const args: string[] = [];
  for (const [k, v] of Object.entries(config ?? {})) args.push("-c", `${k}=${v}`);
  return args;
}

// Parse METABENCH_CODEX_CONFIG (inline JSON object of TOML overrides, e.g.
// '{"model_reasoning_effort":"high"}') into the `-c key=value` config map applied
// to `codex exec`. Scalar/array values are JSON-encoded into valid TOML; nested
// objects/null become literal strings (codex falls back to a literal when a `-c`
// value isn't TOML), so prefer flat scalar overrides. Returns undefined when
// unset/empty; throws on malformed input so a typo fails loudly.
export function parseCodexConfigEnv(raw: string | undefined): Record<string, string> | undefined {
  const s = raw?.trim();
  if (!s) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(s);
  } catch (e) {
    throw new Error(`[codex] METABENCH_CODEX_CONFIG is not valid JSON: ${(e as Error).message}`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("[codex] METABENCH_CODEX_CONFIG must be a JSON object of TOML key=value overrides");
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
    out[k] = typeof v === "string" ? v : JSON.stringify(v);
  }
  return Object.keys(out).length ? out : undefined;
}

// Detect codex's "unrecognized model id → fallback metadata" notice on the event
// stream (e.g. `Model metadata for 'gpt-5-codex' not found. Defaulting to fallback
// metadata`). An unrecognized id silently degrades codex — it may under-perform or
// spuriously DECLINE large tasks ("beyond what I can produce within this session")
// — so the adapter warns and flags the run when it sees this. Pin a recognized id.
export function isCodexMetadataFallback(message: string | undefined): boolean {
  if (!message) return false;
  return /model metadata for .+ not found|defaulting to fallback metadata/i.test(message);
}

// Extract the human-readable message from a codex `--json` stream event: top-level
// `message`, or one nested under `item` (codex emits the metadata-fallback notice
// as an `item.completed` error carrying `item.message`). Feeds isCodexMetadataFallback.
export function codexEventMessage(event: Record<string, unknown>): string | undefined {
  if (typeof event.message === "string") return event.message;
  const item = event.item;
  if (item && typeof item === "object" && typeof (item as Record<string, unknown>).message === "string") {
    return (item as Record<string, unknown>).message as string;
  }
  return undefined;
}

// Codex exec authenticates from CODEX_HOME/auth.json, not from the bare env var,
// so an isolated home must be seeded via `codex login`. The token is taken from
// the environment only (never the host's auth.json), keeping the run hermetic.
export function hasCodexAuth(env: NodeJS.ProcessEnv): boolean {
  return Boolean(env.OPENAI_API_KEY || env.CODEX_ACCESS_TOKEN);
}

// The `codex login` invocation that registers the env token into CODEX_HOME.
// Prefers an API key; falls back to a ChatGPT access token. null when neither set.
export function codexLoginPlan(env: NodeJS.ProcessEnv): { args: string[]; token: string } | null {
  if (env.OPENAI_API_KEY) return { args: ["login", "--with-api-key"], token: env.OPENAI_API_KEY };
  if (env.CODEX_ACCESS_TOKEN) return { args: ["login", "--with-access-token"], token: env.CODEX_ACCESS_TOKEN };
  return null;
}

// Parse the `installed` array of `codex plugin list --json` for provenance.
// Defensive: codex's field set may vary by version, so unknown shapes degrade
// to [] rather than throwing.
function parseInstalledPlugins(json: string): HarnessPluginProvenance["installed"] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return [];
  }
  const rows =
    parsed && typeof parsed === "object" && Array.isArray((parsed as { installed?: unknown }).installed)
      ? (parsed as { installed: unknown[] }).installed
      : Array.isArray(parsed)
        ? parsed
        : [];
  const out: HarnessPluginProvenance["installed"] = [];
  for (const row of rows) {
    if (typeof row !== "object" || row === null) continue;
    const r = row as Record<string, unknown>;
    const id =
      typeof r.pluginId === "string"
        ? r.pluginId
        : typeof r.id === "string"
          ? r.id
          : typeof r.name === "string"
            ? r.name
            : undefined;
    if (!id) continue;
    const entry: HarnessPluginProvenance["installed"][number] = { id };
    if (typeof r.version === "string") entry.version = r.version;
    if (typeof r.enabled === "boolean") entry.enabled = r.enabled;
    out.push(entry);
  }
  return out;
}

export function buildCodexProvenance(args: {
  configDir: string;
  spec: CodexExtensionSpec;
  pluginListJson: string;
  skills: { name: string; source: string }[];
}): HarnessPluginProvenance {
  const prov: HarnessPluginProvenance = {
    config_dir: args.configDir,
    // Codex marketplaces are recorded from the spec (what we configured) rather
    // than re-parsed, since the global default marketplaces also appear in list output.
    marketplaces: (args.spec.marketplaces ?? []).map((source) => ({ source })),
    installed: parseInstalledPlugins(args.pluginListJson),
    mcp_servers: (args.spec.mcpServers ?? []).map((m) => m.name),
    skills: args.skills,
  };
  if (args.spec.config && Object.keys(args.spec.config).length) prov.config = args.spec.config;
  return prov;
}
