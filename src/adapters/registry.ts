import { readFileSync } from "node:fs";
import { ClaudeCodeAdapter, type ClaudeCodeAdapterOptions } from "./claude-code.js";
import { parseSkillsEnv, type ClaudeCodePluginSpec } from "./claude-code-plugins.js";
import { CodexAdapter, type CodexAdapterOptions } from "./codex.js";
import { hasCodexWork, parseCodexConfigEnv, type CodexExtensionSpec } from "./codex-config.js";
import { OpencodeAdapter, type OpencodeAdapterOptions } from "./opencode.js";
import { hasOpencodeWork, parseSkillsEnv as parseOcSkillsEnv, type OpencodeSpec } from "./opencode-config.js";
import { EchoAdapter } from "./echo.js";
import type { HarnessAdapter } from "./types.js";
import {
  listUserHarnessesSync,
  loadProfileInstructions,
  loadUserHarnessSync,
  resolveClaudePluginSpec,
  resolveCodexExtensionSpec,
  resolveOpencodeSpec,
  resolveProfilePath,
  userHarnessHomeDir,
  type LoadedUserHarness,
} from "./user-harness.js";

// A ':'-separated env list (paths or plugin selectors); empties dropped.
const envList = (v: string | undefined): string[] =>
  (v ?? "").split(":").map((s) => s.trim()).filter(Boolean);

function envJsonStringArray(name: string): string[] {
  const value = process.env[name]?.trim();
  if (!value) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error(`${name} must be a JSON string array`);
  }
  if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== "string")) {
    throw new Error(`${name} must be a JSON string array`);
  }
  return parsed;
}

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
  const extraArgs = envJsonStringArray("METABENCH_CLAUDE_EXTRA_ARGS");
  if (extraArgs.length) ccOpts.extraArgs = extraArgs;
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
  const extraArgs = envJsonStringArray("METABENCH_CLAUDE_EXTRA_ARGS");
  if (extraArgs.length) ccOpts.extraArgs = extraArgs;
  return new ClaudeCodeAdapter(ccOpts);
});

// OpenAI Codex CLI harness (CLI only, via `codex exec`). Extensions —
// plugins/skills/config — are configurable on the bare harness via env so it is
// usable without a code change; register a named variant in code for a full
// CodexExtensionSpec (incl. MCP). An isolated CODEX_HOME is ALWAYS built from the
// spec for every codex run (never the host ~/.codex), with auth from
// OPENAI_API_KEY / CODEX_ACCESS_TOKEN; extensions are only installed when set.
registry.set("codex", (opts: AdapterOptions) => {
  const cOpts: CodexAdapterOptions = {};
  if (opts.model) cOpts.model = opts.model;
  const ext: CodexExtensionSpec = {
    skills: parseSkillsEnv(process.env.METABENCH_CODEX_SKILLS),
    marketplaces: envList(process.env.METABENCH_CODEX_MARKETPLACES),
    plugins: envList(process.env.METABENCH_CODEX_PLUGINS),
  };
  const codexConfig = parseCodexConfigEnv(process.env.METABENCH_CODEX_CONFIG);
  if (codexConfig) ext.config = codexConfig;
  if (hasCodexWork(ext)) cOpts.extensions = ext;
  return new CodexAdapter(cOpts);
});

// sst/opencode CLI harness (CLI only, via `opencode run`). Config-file driven,
// so the spec's centerpiece is an arbitrary opencode.json (METABENCH_OPENCODE_CONFIG,
// a JSON file path or inline JSON) plus skills (METABENCH_OPENCODE_SKILLS) — all
// installed into an isolated config/data home (never the host ~/.config/opencode);
// auth comes from provider env keys. Register a named variant in code for a fuller
// OpencodeSpec.
registry.set("opencode", (opts: AdapterOptions) => {
  const cOpts: OpencodeAdapterOptions = {};
  if (opts.model) cOpts.model = opts.model;
  const spec: OpencodeSpec = { skills: parseOcSkillsEnv(process.env.METABENCH_OPENCODE_SKILLS) };
  const cfg = loadOpencodeConfigEnv(process.env.METABENCH_OPENCODE_CONFIG);
  if (cfg) spec.config = cfg;
  const agent = process.env.METABENCH_OPENCODE_AGENT?.trim();
  if (agent) spec.agent = agent;
  const plugins = envList(process.env.METABENCH_OPENCODE_PLUGINS);
  if (plugins.length) spec.plugins = plugins;
  if (hasOpencodeWork(spec)) cOpts.spec = spec;
  return new OpencodeAdapter(cOpts);
});

// METABENCH_OPENCODE_CONFIG may be a path to an opencode.json or inline JSON.
function loadOpencodeConfigEnv(value: string | undefined): Record<string, unknown> | undefined {
  const v = value?.trim();
  if (!v) return undefined;
  const text = v.startsWith("{") ? v : readFileSyncSafe(v);
  if (!text) return undefined;
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    throw new Error(`[opencode] METABENCH_OPENCODE_CONFIG is not valid JSON (path or inline): ${v}`);
  }
}

function readFileSyncSafe(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    throw new Error(`[opencode] METABENCH_OPENCODE_CONFIG file not readable: ${path}`);
  }
}

export function registerAdapter(name: string, factory: AdapterFactory): void {
  registry.set(name, factory);
}

export function getAdapter(name: string, opts: AdapterOptions = {}): HarnessAdapter {
  const factory = registry.get(name);
  if (factory) return factory(opts);
  const userHarness = loadUserHarnessSync(name);
  if (userHarness) return adapterFromUserHarness(userHarness, opts);
  const available = listAdapters().join(", ");
  throw new Error(`Unknown harness "${name}". Available: ${available}`);
}

export function listAdapters(): string[] {
  const names = new Set([...registry.keys()]);
  for (const h of listUserHarnessesSync()) names.add(h.manifest.name);
  return [...names].sort();
}

function adapterFromUserHarness(profile: LoadedUserHarness, opts: AdapterOptions): HarnessAdapter {
  const { manifest, profileDir } = profile;
  const model = opts.model ?? manifest.model;
  const manifestHomeDir = userHarnessHomeDir(manifest);
  const homeDir = manifestHomeDir ? resolveProfilePath(profileDir, manifestHomeDir) : undefined;
  const instructions = loadProfileInstructions(profile);
  if (manifest.type === "claude-code") {
    const ccOpts: ClaudeCodeAdapterOptions = { name: manifest.name };
    if (model) ccOpts.model = model;
    if (homeDir) ccOpts.configTemplateDir = homeDir;
    if (instructions) ccOpts.instructions = instructions;
    if (manifest.claude?.extraArgs?.length) ccOpts.extraArgs = manifest.claude.extraArgs;
    const plugins = resolveClaudePluginSpec(manifest.claude?.plugins, profileDir);
    if (plugins) ccOpts.plugins = plugins;
    return new ClaudeCodeAdapter(ccOpts);
  }
  if (manifest.type === "codex") {
    const cOpts: CodexAdapterOptions = { name: manifest.name };
    if (model) cOpts.model = model;
    if (homeDir) cOpts.homeTemplateDir = homeDir;
    if (instructions) cOpts.instructions = instructions;
    if (manifest.codex?.extraArgs?.length) cOpts.extraArgs = manifest.codex.extraArgs;
    const extensions = resolveCodexExtensionSpec(manifest.codex?.extensions, profileDir);
    if (extensions) cOpts.extensions = extensions;
    return new CodexAdapter(cOpts);
  }
  const oOpts: OpencodeAdapterOptions = { name: manifest.name };
  if (model) oOpts.model = model;
  if (homeDir) oOpts.homeTemplateDir = homeDir;
  if (instructions) oOpts.instructions = instructions;
  if (manifest.opencode?.extraArgs?.length) oOpts.extraArgs = manifest.opencode.extraArgs;
  const spec = resolveOpencodeSpec(manifest.opencode?.spec, profileDir);
  if (spec) oOpts.spec = spec;
  return new OpencodeAdapter(oOpts);
}
