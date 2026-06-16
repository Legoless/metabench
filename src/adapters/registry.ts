import { ClaudeCodeAdapter, type ClaudeCodeAdapterOptions } from "./claude-code.js";
import { parseSkillsEnv, type ClaudeCodePluginSpec } from "./claude-code-plugins.js";
import { EchoAdapter } from "./echo.js";
import type { HarnessAdapter } from "./types.js";

export interface AdapterOptions {
  model?: string;
}

export type AdapterFactory = (opts: AdapterOptions) => HarnessAdapter;

const registry = new Map<string, AdapterFactory>();
registry.set("echo", () => new EchoAdapter());
// Skills configured for ANY claude-code harness via env (a ':'-separated list of
// SKILL.md directories) — so the bare harness supports skills, not just plugins.
const envSkills = () => parseSkillsEnv(process.env.METABENCH_CLAUDE_SKILLS);
registry.set("claude-code", (opts: AdapterOptions) => {
  const ccOpts: ClaudeCodeAdapterOptions = {};
  if (opts.model) ccOpts.model = opts.model;
  const skills = envSkills();
  if (skills.length) ccOpts.plugins = { skills };
  return new ClaudeCodeAdapter(ccOpts);
});

// Claude Code augmented with the ruflo plugin (commands/agents/skills) + its MCP
// server, installed into an isolated config dir per run. Reported as its own
// harness so reports compare it against bare claude-code. The marketplace/plugin/
// MCP command are overridable via env to pin versions for reproducibility
// (defaults follow ruflo's documented install: github.com/ruvnet/ruflo).
registry.set("claude-code-ruflo", (opts: AdapterOptions) => {
  const plugins: ClaudeCodePluginSpec = {
    marketplaces: [process.env.METABENCH_RUFLO_MARKETPLACE?.trim() || "ruvnet/ruflo"],
    install: [process.env.METABENCH_RUFLO_PLUGIN?.trim() || "ruflo-core@ruflo"],
    mcpServers: [
      {
        name: "ruflo",
        // `|| default` (not `??`) so an empty/whitespace env value falls back
        // instead of producing a blank command or [""] args.
        command: process.env.METABENCH_RUFLO_MCP_COMMAND?.trim() || "npx",
        args: (process.env.METABENCH_RUFLO_MCP_ARGS?.trim() || "ruflo@latest mcp start")
          .split(/\s+/)
          .filter(Boolean),
      },
    ],
  };
  // Extra skills (METABENCH_CLAUDE_SKILLS) layer on top of ruflo's own.
  const skills = envSkills();
  if (skills.length) plugins.skills = skills;
  const ccOpts: ClaudeCodeAdapterOptions = { name: "claude-code-ruflo", plugins };
  if (opts.model) ccOpts.model = opts.model;
  return new ClaudeCodeAdapter(ccOpts);
});

export function registerAdapter(name: string, factory: AdapterFactory): void {
  registry.set(name, factory);
}

export function getAdapter(name: string, opts: AdapterOptions = {}): HarnessAdapter {
  const factory = registry.get(name);
  if (!factory) {
    const available = [...registry.keys()].join(", ");
    throw new Error(`Unknown harness "${name}". Available: ${available}`);
  }
  return factory(opts);
}

export function listAdapters(): string[] {
  return [...registry.keys()];
}
