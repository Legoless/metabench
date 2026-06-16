// Pure, side-effect-free planning for loading Claude Code plugins/MCP servers
// into an isolated config dir, plus parsers for the provenance the install
// emits. Kept separate from the adapter (which performs the I/O) so the command
// construction can be unit-tested without spawning `claude` — mirrors the
// stage.ts "plan, then execute" split.
//
// The install model (verified against claude v2.1.178):
//   * Everything is installed at `--scope user` into an isolated CLAUDE_CONFIG_DIR,
//     so the host's real ~/.claude plugin/marketplace state is never mutated.
//   * User-scope installs load (and are trusted) automatically when `claude -p`
//     runs against the same config dir — no interactive `/plugin` step, no
//     `.mcp.json` pending-approval gate.
import { basename, join } from "node:path";
import type { HarnessPluginProvenance } from "../results/schema.js";

// A skill is a directory containing SKILL.md. Copying it into the isolated
// config dir's skills/ folder makes it load (and resolve as /<name>) on the
// next `claude -p` session — no install command, verified against v2.1.178.
export interface ClaudeCodeSkill {
  // Local path to a skill directory that contains SKILL.md (relative paths
  // resolve against the adapter's cwd).
  source: string;
  // Invocation name + install-dir basename (defaults to the source basename).
  name?: string;
}

export interface ClaudeCodeMcpServer {
  name: string;
  // stdio transport: the command + args claude spawns (e.g. "npx", ["ruflo@latest","mcp","start"]).
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  // remote transports use `url` instead of command/args.
  transport?: "http" | "sse";
  url?: string;
}

export interface ClaudeCodePluginSpec {
  // Marketplaces to add — a URL, local path, or GitHub "owner/repo" (e.g. "ruvnet/ruflo").
  marketplaces?: string[];
  // Plugins to install — "plugin" or "plugin@marketplace" (e.g. "ruflo-core@ruflo").
  install?: string[];
  // MCP servers to register (user scope).
  mcpServers?: ClaudeCodeMcpServer[];
  // Standalone skills (SKILL.md directories) to load at personal scope.
  skills?: ClaudeCodeSkill[];
}

export interface PluginSetupCommand {
  // Human label for progress logging and error messages.
  label: string;
  // Args passed to the `claude` binary (the binary itself is prepended by the caller).
  args: string[];
}

// True when the spec asks for any harness extension work (plugins, MCP, or
// skills) — the bare claude-code adapter has none and skips the isolated setup.
export function hasPluginWork(spec: ClaudeCodePluginSpec | undefined): boolean {
  if (!spec) return false;
  return Boolean(
    spec.marketplaces?.length || spec.install?.length || spec.mcpServers?.length || spec.skills?.length,
  );
}

export interface SkillInstall {
  // Invocation name and the basename of the install dir.
  name: string;
  // The configured source path (as given; resolved to absolute by the adapter).
  source: string;
  // Destination inside the isolated config dir: <configDir>/skills/<name>.
  dest: string;
}

// Pure: map each configured skill to its destination under the isolated config
// dir's skills/ folder. The adapter performs the actual copy + SKILL.md check.
// Throws on a duplicate resolved name, which would otherwise silently overwrite.
export function planSkillInstalls(skills: ClaudeCodeSkill[], configDir: string): SkillInstall[] {
  const seen = new Set<string>();
  return skills.map((sk) => {
    const name = sk.name?.trim() || basename(sk.source.replace(/[\\/]+$/, ""));
    if (!name) throw new Error(`[claude-code] skill source has no usable name: "${sk.source}"`);
    if (seen.has(name)) {
      throw new Error(`[claude-code] duplicate skill name "${name}" (set distinct "name"s)`);
    }
    seen.add(name);
    return { name, source: sk.source, dest: join(configDir, "skills", name) };
  });
}

// The isolated harness config dir is built from the spec and never reads
// ~/.claude, so authentication must be supplied via the environment (no
// credential is seeded from the host). True when any config-dir-independent
// auth strategy is present: an API key / bearer / OAuth token, or an opt-in to
// a cloud provider's ambient credentials (Bedrock/Vertex).
export function hasExplicitAuth(env: NodeJS.ProcessEnv): boolean {
  const flag = (v: string | undefined): boolean =>
    !!v && v !== "0" && v.toLowerCase() !== "false";
  return Boolean(
    env.ANTHROPIC_API_KEY ||
      env.ANTHROPIC_AUTH_TOKEN ||
      env.CLAUDE_CODE_OAUTH_TOKEN ||
      flag(env.CLAUDE_CODE_USE_BEDROCK) ||
      flag(env.CLAUDE_CODE_USE_VERTEX),
  );
}

// Parse a METABENCH_CLAUDE_SKILLS env value (path-delimiter-separated skill
// directories) into a skill list. Empty/whitespace entries are dropped.
export function parseSkillsEnv(value: string | undefined): ClaudeCodeSkill[] {
  if (!value) return [];
  return value
    .split(":")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((source) => ({ source }));
}

// The ordered `claude` invocations that install a spec into an isolated config
// dir (all run with CLAUDE_CONFIG_DIR set to that dir). Marketplaces are added
// before the plugins that reference them; MCP servers are added last.
export function planPluginSetup(spec: ClaudeCodePluginSpec): PluginSetupCommand[] {
  const cmds: PluginSetupCommand[] = [];
  for (const source of spec.marketplaces ?? []) {
    cmds.push({
      label: `marketplace add ${source}`,
      args: ["plugin", "marketplace", "add", source, "--scope", "user"],
    });
  }
  for (const plugin of spec.install ?? []) {
    cmds.push({
      label: `plugin install ${plugin}`,
      args: ["plugin", "install", plugin, "--scope", "user"],
    });
  }
  for (const mcp of spec.mcpServers ?? []) {
    cmds.push({ label: `mcp add ${mcp.name}`, args: mcpAddArgs(mcp) });
  }
  return cmds;
}

// Build `claude mcp add` argv. Remote (http/sse) servers take a URL; stdio
// servers take a command + args after a `--` delimiter (mirrors the documented
// `claude mcp add my-server -e K=V -- npx my-mcp-server` form).
function mcpAddArgs(mcp: ClaudeCodeMcpServer): string[] {
  if (mcp.transport === "http" || mcp.transport === "sse") {
    if (!mcp.url) {
      throw new Error(`[claude-code] MCP server "${mcp.name}" has transport "${mcp.transport}" but no url`);
    }
    return ["mcp", "add", "--transport", mcp.transport, mcp.name, mcp.url, "--scope", "user"];
  }
  if (!mcp.command) {
    throw new Error(`[claude-code] MCP server "${mcp.name}" has no command (and no http/sse transport)`);
  }
  const args = ["mcp", "add", mcp.name];
  for (const [k, v] of Object.entries(mcp.env ?? {})) args.push("-e", `${k}=${v}`);
  args.push("--scope", "user", "--", mcp.command, ...(mcp.args ?? []));
  return args;
}

// Parse the JSON emitted by `claude plugin list --json` /
// `claude plugin marketplace list --json` into typed provenance. Defensive:
// claude's exact field set varies by version, so unknown shapes degrade to []
// rather than throwing (provenance is best-effort, not load-bearing).
export function buildPluginProvenance(args: {
  configDir: string;
  pluginListJson: string;
  marketplaceListJson: string;
  mcpServerNames: string[];
  skills: { name: string; source: string }[];
}): HarnessPluginProvenance {
  return {
    config_dir: args.configDir,
    marketplaces: parseMarketplaces(args.marketplaceListJson),
    installed: parseInstalled(args.pluginListJson),
    mcp_servers: args.mcpServerNames,
    skills: args.skills,
  };
}

function parseJsonArray(text: string): unknown[] {
  try {
    const v = JSON.parse(text);
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

function parseInstalled(json: string): HarnessPluginProvenance["installed"] {
  const out: HarnessPluginProvenance["installed"] = [];
  for (const row of parseJsonArray(json)) {
    if (typeof row !== "object" || row === null) continue;
    const r = row as Record<string, unknown>;
    const id = typeof r.id === "string" ? r.id : typeof r.name === "string" ? r.name : undefined;
    if (!id) continue;
    const entry: HarnessPluginProvenance["installed"][number] = { id };
    if (typeof r.version === "string") entry.version = r.version;
    if (typeof r.enabled === "boolean") entry.enabled = r.enabled;
    out.push(entry);
  }
  return out;
}

function parseMarketplaces(json: string): HarnessPluginProvenance["marketplaces"] {
  const out: HarnessPluginProvenance["marketplaces"] = [];
  for (const row of parseJsonArray(json)) {
    if (typeof row !== "object" || row === null) continue;
    const r = row as Record<string, unknown>;
    const entry: HarnessPluginProvenance["marketplaces"][number] = {};
    if (typeof r.name === "string") entry.name = r.name;
    // Prefer the concrete locator (repo/url) over `source`, which claude reports
    // as the bare type string (e.g. "github") rather than "ruvnet/ruflo".
    const source = r.repo ?? r.url ?? r.source;
    if (typeof source === "string") entry.source = source;
    if (entry.name || entry.source) out.push(entry);
  }
  return out;
}
