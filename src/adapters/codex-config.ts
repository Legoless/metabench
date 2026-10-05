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
import {
  HARNESS_EXTENSION_PROVENANCE_SCHEMA,
  HARNESS_EFFORT_LEVELS,
  harnessConfigProvenance,
  type HarnessPluginProvenance,
} from "../results/schema.js";
import { safeProvenanceSource } from "./extension-provenance.js";
import { isSensitiveName } from "./secrets.js";

// A Codex skill is the same SKILL.md-directory shape as a Claude Code skill.
export type CodexSkill = ClaudeCodeSkill;
// Skill dir layout + env parsing are identical across CLIs, so reuse them.
export { planSkillInstalls, parseSkillsEnv };

export interface CodexMcpServer {
  name: string;
  // stdio transport: command + args codex launches after the `--` delimiter.
  command?: string;
  args?: string[];
  // MCP variable name -> host environment-variable name. Values are references,
  // never literal secrets.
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
// always hermetic: it builds an isolated CODEX_HOME, optionally copying only the
// standard auth.json, so host settings/extensions never bleed in. The home is
// prepared for EVERY run; extensions are only installed when the spec defines work.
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
  for (const [index, source] of (spec.marketplaces ?? []).entries()) {
    cmds.push({ label: `plugin marketplace add ${index + 1}`, args: ["plugin", "marketplace", "add", source] });
  }
  for (const [index, plugin] of (spec.plugins ?? []).entries()) {
    cmds.push({ label: `plugin add ${index + 1}`, args: ["plugin", "add", plugin] });
  }
  for (const mcp of spec.mcpServers ?? []) {
    cmds.push({ label: `mcp add ${mcp.name}`, args: mcpAddArgs(mcp) });
  }
  return cmds;
}

// Build `codex mcp add` argv. HTTP servers take --url (+ optional bearer token
// env var); stdio servers take a command + args after the `--` delimiter.
// Environment references are applied separately through runtime config so
// literal secret values never enter setup-process argv.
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
  validateMcpEnvReferences(mcp);
  args.push("--", mcp.command, ...(mcp.args ?? []));
  return args;
}

// Codex forwards process-environment variables named by env_vars. The profile
// may map a target MCP variable to a differently named host variable, so resolve
// that mapping before launch and expose only the target name to Codex. HTTP
// bearer-token variables are already target names and pass through unchanged.
export function codexMcpEnvironment(
  spec: CodexExtensionSpec | undefined,
  env: NodeJS.ProcessEnv,
): Record<string, string> {
  const out: Record<string, string> = {};
  const targetSources = new Map<string, string>();
  for (const mcp of spec?.mcpServers ?? []) {
    validateMcpEnvReferences(mcp);
    for (const [target, source] of Object.entries(mcp.env ?? {})) {
      const previous = targetSources.get(target);
      if (previous && previous !== source) {
        throw new Error(
          `[codex] MCP environment target "${target}" maps to both "${previous}" and "${source}"; ` +
            "Codex forwards one process environment per run, so target names must have one source",
        );
      }
      targetSources.set(target, source);
      const value = env[source];
      if (value !== undefined) out[target] = value;
    }
    if (mcp.bearerTokenEnvVar) {
      assertEnvName(mcp.bearerTokenEnvVar, mcp.name);
      const value = env[mcp.bearerTokenEnvVar];
      if (value !== undefined) out[mcp.bearerTokenEnvVar] = value;
    }
  }
  return out;
}

// Runtime -c values contain target variable names only; their values are
// forwarded separately through the launcher's mode-0600 env file.
export function codexMcpEnvConfigArgs(spec: CodexExtensionSpec | undefined): string[] {
  const args: string[] = [];
  for (const mcp of spec?.mcpServers ?? []) {
    validateMcpEnvReferences(mcp);
    const targets = Object.keys(mcp.env ?? {}).sort();
    if (targets.length === 0) continue;
    args.push(
      "-c",
      `mcp_servers.${tomlKey(mcp.name)}.env_vars=[${targets.map((name) => JSON.stringify(name)).join(", ")}]`,
    );
  }
  return args;
}

function validateMcpEnvReferences(mcp: CodexMcpServer): void {
  for (const [name, source] of Object.entries(mcp.env ?? {})) {
    assertEnvName(name, mcp.name);
    assertEnvName(source, mcp.name);
  }
}

function assertEnvName(value: string, server: string): void {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) {
    throw new Error(
      `[codex] MCP server "${server}" env values must be host environment-variable names, not literals; ` +
        "the configured mapping contains an invalid variable name",
    );
  }
}

function tomlKey(value: string): string {
  return /^[A-Za-z0-9_-]+$/.test(value) ? value : JSON.stringify(value);
}

// `-c key=value` overrides for `codex exec` (values are TOML; codex parses each
// and falls back to a literal string if it does not parse).
export function codexConfigArgs(config: Record<string, string> | undefined): string[] {
  const entries = Object.entries(config ?? {});
  for (const [k, v] of entries) {
    const leaf = k.split(".").at(-1)?.replace(/^["']|["']$/g, "") ?? k;
    if (isSensitiveName(k) || isSensitiveName(leaf) || compositeContainsSecret(v)) {
      throw new Error(
        "[codex] config override looks secret-bearing; literal config values are placed in " +
          "process/container argv. Use a Codex-supported environment-variable reference instead " +
          "(for MCP, use mcpServers[].env or bearerTokenEnvVar)",
      );
    }
  }
  const args: string[] = [];
  for (const [k, v] of entries) args.push("-c", `${k}=${v}`);
  return args;
}

// Codex 0.155.1 applies ordered config overrides, then enables, then disables.
// Never persist raw values or infer defaults; unsupported overrides stay unknown.
export function codexSettings(
  config: Record<string, string> | undefined,
  extraArgs: readonly string[] = [],
): HarnessPluginProvenance["settings"] {
  const settings: NonNullable<HarnessPluginProvenance["settings"]> = {};
  let enabled = false;
  let disabled = false;
  const applyConfig = (entry: string): void => {
    const separator = entry.indexOf("=");
    if (separator < 0) return;
    const key = entry.slice(0, separator).trim();
    const value = entry.slice(separator + 1).trim();
    if (key === "model_reasoning_effort") {
      delete settings.effort;
      let effort: unknown = value;
      if (value.startsWith('"')) {
        try { effort = JSON.parse(value); } catch { return; }
      } else if (value.startsWith("'") && value.endsWith("'")) {
        effort = value.slice(1, -1);
      }
      const known = HARNESS_EFFORT_LEVELS.find((level) => level === effort);
      if (known) settings.effort = known;
    } else if (key === "features.ultracode") {
      delete settings.ultracode;
      if (value === "true" || value === "false") settings.ultracode = value === "true";
    }
  };
  for (const [key, value] of Object.entries(config ?? {})) applyConfig(`${key}=${value}`);
  for (let index = 0; index < extraArgs.length; index++) {
    let flag = extraArgs[index]!;
    if (flag === "--") break;
    let value: string | undefined;
    if (["-c", "--config", "--enable", "--disable"].includes(flag)) value = extraArgs[++index];
    else if (/^--(?:config|enable|disable)=/.test(flag)) {
      const separator = flag.indexOf("=");
      value = flag.slice(separator + 1);
      flag = flag.slice(0, separator);
    } else if (flag.startsWith("-c") && flag.length > 2) {
      value = flag.slice(2).replace(/^=/, "");
      flag = "-c";
    }
    if (value === undefined) continue;
    if (flag === "-c" || flag === "--config") applyConfig(value);
    else if (value === "ultracode") {
      if (flag === "--enable") enabled = true;
      else if (flag === "--disable") disabled = true;
    }
  }
  if (enabled) settings.ultracode = true;
  if (disabled) settings.ultracode = false;
  return Object.keys(settings).length ? settings : undefined;
}

function compositeContainsSecret(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return false;

  const sensitiveText = (text: string): boolean => {
    const decoded = text.replace(/\\u([0-9a-f]{4})|\\U([0-9a-f]{8})/gi, (match, short, long) => {
      const codePoint = Number.parseInt(short ?? long, 16);
      return codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : match;
    });
    const words = decoded.match(/[A-Za-z][A-Za-z0-9_-]*/g) ?? [];
    return words.some(isSensitiveName) ||
      /\b(?:bearer|basic)\s+[A-Za-z0-9._~+/=-]{4,}/i.test(decoded) ||
      /\b(?:sk|rk|pk|gh[pousr])[-_][A-Za-z0-9_-]{8,}\b/i.test(decoded) ||
      /\bAKIA[0-9A-Z]{16}\b/.test(decoded) ||
      /-----BEGIN [^-]*PRIVATE KEY-----/.test(decoded);
  };

  const inspect = (entry: unknown): boolean => {
    if (typeof entry === "string") return sensitiveText(entry);
    if (Array.isArray(entry)) return entry.some(inspect);
    if (!entry || typeof entry !== "object") return false;
    return Object.entries(entry).some(([key, nested]) => sensitiveText(key) || inspect(nested));
  };

  try {
    if (inspect(JSON.parse(trimmed))) return true;
  } catch {
    // TOML inline tables/arrays are not JSON; the conservative lexical scan below
    // covers both keys and string values without attempting a second parser.
  }
  if (sensitiveText(trimmed)) return true;
  try {
    return sensitiveText(decodeURIComponent(trimmed));
  } catch {
    return false;
  }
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
  } catch {
    throw new Error("[codex] METABENCH_CODEX_CONFIG must contain valid configuration JSON");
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

// Explicit env tokens available for seeding CODEX_HOME via `codex login`.
// The adapter prefers a copied file-backed auth.json (ChatGPT plan) over these;
// env login is only the fallback when no auth.json is present.
export function hasCodexAuth(env: NodeJS.ProcessEnv): boolean {
  return Boolean(env.OPENAI_API_KEY || env.CODEX_ACCESS_TOKEN);
}

// The `codex login` invocation that registers the env token into CODEX_HOME.
// Among env tokens, prefers an API key over a ChatGPT access token. null when
// neither is set. Callers must skip this when file-backed auth.json already exists.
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
  skills: HarnessPluginProvenance["skills"];
  marketplaces?: HarnessPluginProvenance["marketplaces"];
  extraArgs?: readonly string[];
}): HarnessPluginProvenance {
  const settings = codexSettings(args.spec.config, args.extraArgs);
  const prov: HarnessPluginProvenance = {
    schema: HARNESS_EXTENSION_PROVENANCE_SCHEMA,
    // Codex marketplaces are recorded from the spec (what we configured) rather
    // than re-parsed, since the global default marketplaces also appear in list output.
    marketplaces: args.marketplaces ??
      (args.spec.marketplaces ?? []).map((source) => ({ source: safeProvenanceSource(source) })),
    installed: parseInstalledPlugins(args.pluginListJson),
    mcp_servers: (args.spec.mcpServers ?? []).map((m) => m.name),
    skills: args.skills,
    ...harnessConfigProvenance(args.spec.config),
    ...(settings ? { settings } : {}),
  };
  return prov;
}
