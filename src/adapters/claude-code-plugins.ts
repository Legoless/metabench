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
import type { HarnessPluginProvenance } from "../results/schema.js";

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
}

export interface PluginSetupCommand {
  // Human label for progress logging and error messages.
  label: string;
  // Args passed to the `claude` binary (the binary itself is prepended by the caller).
  args: string[];
}

export function hasPluginWork(spec: ClaudeCodePluginSpec | undefined): boolean {
  if (!spec) return false;
  return Boolean(spec.marketplaces?.length || spec.install?.length || spec.mcpServers?.length);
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
}): HarnessPluginProvenance {
  return {
    config_dir: args.configDir,
    marketplaces: parseMarketplaces(args.marketplaceListJson),
    installed: parseInstalled(args.pluginListJson),
    mcp_servers: args.mcpServerNames,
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
