import { readFileSync } from "node:fs";
import { AntigravityAdapter, type AntigravityAdapterOptions } from "./antigravity.js";
import { ClaudeCodeAdapter, type ClaudeCodeAdapterOptions } from "./claude-code.js";
import { parseSkillsEnv, type ClaudeCodePluginSpec } from "./claude-code-plugins.js";
import { CodexAdapter, type CodexAdapterOptions } from "./codex.js";
import { CustomAdapter, type CustomAdapterOptions } from "./custom.js";
import { hasCodexWork, parseCodexConfigEnv, type CodexExtensionSpec } from "./codex-config.js";
import { GrokAdapter, type GrokAdapterOptions } from "./grok.js";
import { KimicodeAdapter, type KimicodeAdapterOptions } from "./kimicode.js";
import { MusecodeAdapter, type MusecodeAdapterOptions } from "./musecode.js";
import { OpencodeAdapter, type OpencodeAdapterOptions } from "./opencode.js";
import { hasOpencodeWork, parseSkillsEnv as parseOcSkillsEnv, type OpencodeSpec } from "./opencode-config.js";
import type { HarnessAdapter } from "./types.js";
import { requireAdapterSettings } from "./effort.js";
import {
  listHarnessProfilesSync,
  loadBuiltInHarnessSync,
  loadHarnessProfileSync,
  resolveClaudePluginSpec,
  resolveCodexExtensionSpec,
  resolveOpencodeSpec,
  resolveProfilePath,
  type LoadedUserHarness,
  type UserHarnessType,
} from "./user-harness.js";

// A ':'-separated env list (paths or plugin selectors); empties dropped.
const envList = (v: string | undefined): string[] =>
  (v ?? "").split(":").map((s) => s.trim()).filter(Boolean);

function envJsonStringArray(name: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const value = env[name]?.trim();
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

// Per-CLI model env overrides. One precedence for built-in and profile-backed
// harnesses alike (and for the plan): --model > env > harness.json model.
const MODEL_ENV: Record<Exclude<UserHarnessType, "custom">, readonly string[]> = {
  antigravity: ["METABENCH_ANTIGRAVITY_MODEL"],
  "claude-code": ["METABENCH_CLAUDE_MODEL"],
  codex: ["METABENCH_CODEX_MODEL"],
  grok: ["METABENCH_GROK_MODEL"],
  kimicode: ["METABENCH_KIMICODE_MODEL", "KIMI_MODEL_NAME"],
  musecode: ["METABENCH_MUSECODE_MODEL"],
  opencode: ["METABENCH_OPENCODE_MODEL"],
};

export function modelFromEnv(type: UserHarnessType, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (type === "custom") return undefined;
  for (const name of MODEL_ENV[type]) {
    const value = env[name]?.trim();
    if (value) return value;
  }
  return undefined;
}

export interface AdapterOptions {
  model?: string;
  env?: NodeJS.ProcessEnv;
}

export type AdapterFactory = (opts: AdapterOptions) => HarnessAdapter;

const registry = new Map<string, AdapterFactory>();
// Skills configured for ANY claude-code harness via env (a ':'-separated list of
// SKILL.md directories) — so the bare harness supports skills, not just plugins.
registry.set("claude-code", (opts: AdapterOptions) => {
  const env = opts.env ?? process.env;
  const profile = loadBuiltInHarnessSync("claude-code");
  const ccOpts: ClaudeCodeAdapterOptions = { env };
  const model = opts.model ?? modelFromEnv("claude-code", env) ?? profile?.manifest.model;
  if (model) ccOpts.model = model;
  const extraArgs = envJsonStringArray("METABENCH_CLAUDE_EXTRA_ARGS", env);
  const profileExtraArgs = profile?.manifest.extraArgs ?? [];
  if (profileExtraArgs.length || extraArgs.length) ccOpts.extraArgs = [...profileExtraArgs, ...extraArgs];
  if (profile?.manifest.authEnv?.length) ccOpts.authEnv = profile.manifest.authEnv;
  const profilePlugins = profile ? resolveClaudePluginSpec(profile.manifest, profile.profileDir) : undefined;
  const plugins = mergeClaudePluginSpec(profilePlugins, { skills: parseSkillsEnv(env.METABENCH_CLAUDE_SKILLS) });
  if (hasClaudePluginSpec(plugins)) ccOpts.plugins = plugins;
  return new ClaudeCodeAdapter(ccOpts);
});

// OpenAI Codex CLI harness (CLI only, via `codex exec`). Extensions —
// plugins/skills/config — are configurable on the bare harness via env so it is
// usable without a code change; register a named variant in code for a full
// CodexExtensionSpec (incl. MCP). An isolated CODEX_HOME is ALWAYS built from the
// spec for every codex run; auth prefers standard auth.json (ChatGPT plan) and
// only falls back to OPENAI_API_KEY / CODEX_ACCESS_TOKEN via `codex login`.
// Extensions install only when set.
registry.set("codex", (opts: AdapterOptions) => {
  const env = opts.env ?? process.env;
  const profile = loadBuiltInHarnessSync("codex");
  const cOpts: CodexAdapterOptions = { env };
  const model = opts.model ?? modelFromEnv("codex", env) ?? profile?.manifest.model;
  if (model) cOpts.model = model;
  const profileExtraArgs = profile?.manifest.extraArgs ?? [];
  if (profileExtraArgs.length) cOpts.extraArgs = profileExtraArgs;
  if (profile?.manifest.authEnv?.length) cOpts.authEnv = profile.manifest.authEnv;
  const envExt: CodexExtensionSpec = {
    skills: parseSkillsEnv(env.METABENCH_CODEX_SKILLS),
    marketplaces: envList(env.METABENCH_CODEX_MARKETPLACES),
    plugins: envList(env.METABENCH_CODEX_PLUGINS),
  };
  const codexConfig = parseCodexConfigEnv(env.METABENCH_CODEX_CONFIG);
  if (codexConfig) envExt.config = codexConfig;
  const profileExt = profile ? resolveCodexExtensionSpec(profile.manifest, profile.profileDir) : undefined;
  const ext = mergeCodexExtensionSpec(profileExt, envExt);
  if (hasCodexWork(ext)) cOpts.extensions = ext;
  return new CodexAdapter(cOpts);
});

registry.set("kimicode", (opts: AdapterOptions) => {
  const env = opts.env ?? process.env;
  const profile = loadBuiltInHarnessSync("kimicode");
  const kOpts: KimicodeAdapterOptions = { env };
  const model = opts.model ?? modelFromEnv("kimicode", env) ?? profile?.manifest.model;
  if (model) kOpts.model = model;
  if (profile?.manifest.baseUrl) kOpts.baseUrl = profile.manifest.baseUrl;
  if (profile?.manifest.providerType) kOpts.providerType = profile.manifest.providerType;
  const profileExtraArgs = profile?.manifest.extraArgs ?? [];
  if (profileExtraArgs.length) kOpts.extraArgs = profileExtraArgs;
  if (profile?.manifest.authEnv?.length) kOpts.authEnv = profile.manifest.authEnv;
  return new KimicodeAdapter(kOpts);
});

registry.set("grok", (opts: AdapterOptions) => {
  const env = opts.env ?? process.env;
  const profile = loadBuiltInHarnessSync("grok");
  const gOpts: GrokAdapterOptions = { env };
  const model = opts.model ?? modelFromEnv("grok", env) ?? profile?.manifest.model;
  if (model) gOpts.model = model;
  const profileExtraArgs = profile?.manifest.extraArgs ?? [];
  if (profileExtraArgs.length) gOpts.extraArgs = profileExtraArgs;
  if (profile?.manifest.authEnv?.length) gOpts.authEnv = profile.manifest.authEnv;
  return new GrokAdapter(gOpts);
});

// Meta Muse Code CLI harness (native binary, via `muse exec --json`). Auth
// prefers a file-backed Muse auth.json (subscription login) over META_API_KEY.
registry.set("musecode", (opts: AdapterOptions) => {
  const env = opts.env ?? process.env;
  const profile = loadBuiltInHarnessSync("musecode");
  const mOpts: MusecodeAdapterOptions = { env };
  const model = opts.model ?? modelFromEnv("musecode", env) ?? profile?.manifest.model;
  if (model) mOpts.model = model;
  const profileExtraArgs = profile?.manifest.extraArgs ?? [];
  if (profileExtraArgs.length) mOpts.extraArgs = profileExtraArgs;
  if (profile?.manifest.authEnv?.length) mOpts.authEnv = profile.manifest.authEnv;
  return new MusecodeAdapter(mOpts);
});

// Google Antigravity CLI harness (native `agy` binary, via `agy -p
// --output-format stream-json`). Auth is the CLI's OAuth token file, from
// METABENCH_ANTIGRAVITY_OAUTH_TOKEN or the operator's agy app data dir.
registry.set("antigravity", (opts: AdapterOptions) => {
  const env = opts.env ?? process.env;
  const profile = loadBuiltInHarnessSync("antigravity");
  const aOpts: AntigravityAdapterOptions = { env };
  const model = opts.model ?? modelFromEnv("antigravity", env) ?? profile?.manifest.model;
  if (model) aOpts.model = model;
  const profileExtraArgs = profile?.manifest.extraArgs ?? [];
  if (profileExtraArgs.length) aOpts.extraArgs = profileExtraArgs;
  if (profile?.manifest.authEnv?.length) aOpts.authEnv = profile.manifest.authEnv;
  return new AntigravityAdapter(aOpts);
});

// sst/opencode CLI harness (CLI only, via `opencode run`). Config-file driven,
// so the spec's centerpiece is an arbitrary opencode.json (METABENCH_OPENCODE_CONFIG,
// a JSON file path or inline JSON) plus skills (METABENCH_OPENCODE_SKILLS) — all
// installed into an isolated config/data home. Auth prefers provider env keys and
// otherwise copies only standard auth.json. Register a named variant in code for
// a fuller OpencodeSpec.
registry.set("opencode", (opts: AdapterOptions) => {
  const env = opts.env ?? process.env;
  const profile = loadBuiltInHarnessSync("opencode");
  const cOpts: OpencodeAdapterOptions = { env };
  const model = opts.model ?? modelFromEnv("opencode", env) ?? profile?.manifest.model;
  if (model) cOpts.model = model;
  const profileExtraArgs = profile?.manifest.extraArgs ?? [];
  if (profileExtraArgs.length) cOpts.extraArgs = profileExtraArgs;
  if (profile?.manifest.authEnv?.length) cOpts.authEnv = profile.manifest.authEnv;
  const envSpec: OpencodeSpec = { skills: parseOcSkillsEnv(env.METABENCH_OPENCODE_SKILLS) };
  const cfg = loadOpencodeConfigEnv(env.METABENCH_OPENCODE_CONFIG);
  if (cfg) envSpec.config = cfg;
  const agent = env.METABENCH_OPENCODE_AGENT?.trim();
  if (agent) envSpec.agent = agent;
  const plugins = envList(env.METABENCH_OPENCODE_PLUGINS);
  if (plugins.length) envSpec.plugins = plugins;
  const profileSpec = profile ? resolveOpencodeSpec(profile.manifest, profile.profileDir) : undefined;
  const spec = mergeOpencodeSpec(profileSpec, envSpec);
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
    throw new Error("[opencode] METABENCH_OPENCODE_CONFIG must contain valid configuration JSON");
  }
}

function readFileSyncSafe(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    throw new Error("[opencode] METABENCH_OPENCODE_CONFIG file is not readable");
  }
}

export function registerAdapter(name: string, factory: AdapterFactory): void {
  registry.set(name, factory);
}

export function getAdapter(name: string, opts: AdapterOptions = {}): HarnessAdapter {
  const factory = registry.get(name);
  const userHarness = factory ? undefined : loadHarnessProfileSync(name);
  if (factory || userHarness) {
    const adapter = factory ? factory(opts) : adapterFromUserHarness(userHarness!, opts);
    requireAdapterSettings(adapter);
    return adapter;
  }
  const available = listAdapters().join(", ");
  throw new Error(`Unknown harness "${name}". Available: ${available}`);
}

export function listAdapters(): string[] {
  const names = new Set([...registry.keys()]);
  for (const h of listHarnessProfilesSync()) names.add(h.manifest.name);
  return [...names].sort();
}

function mergeClaudePluginSpec(
  base: ClaudeCodePluginSpec | undefined,
  overlay: ClaudeCodePluginSpec | undefined,
): ClaudeCodePluginSpec | undefined {
  const merged: ClaudeCodePluginSpec = {
    marketplaces: [...(base?.marketplaces ?? []), ...(overlay?.marketplaces ?? [])],
    install: [...(base?.install ?? []), ...(overlay?.install ?? [])],
    mcpServers: [...(base?.mcpServers ?? []), ...(overlay?.mcpServers ?? [])],
    skills: [...(base?.skills ?? []), ...(overlay?.skills ?? [])],
  };
  return hasClaudePluginSpec(merged) ? merged : undefined;
}

function hasClaudePluginSpec(spec: ClaudeCodePluginSpec | undefined): boolean {
  return Boolean(
    spec?.marketplaces?.length ||
      spec?.install?.length ||
      spec?.mcpServers?.length ||
      spec?.skills?.length,
  );
}

function mergeCodexExtensionSpec(
  base: CodexExtensionSpec | undefined,
  overlay: CodexExtensionSpec | undefined,
): CodexExtensionSpec | undefined {
  const merged: CodexExtensionSpec = {
    marketplaces: [...(base?.marketplaces ?? []), ...(overlay?.marketplaces ?? [])],
    plugins: [...(base?.plugins ?? []), ...(overlay?.plugins ?? [])],
    mcpServers: [...(base?.mcpServers ?? []), ...(overlay?.mcpServers ?? [])],
    skills: [...(base?.skills ?? []), ...(overlay?.skills ?? [])],
    config: { ...(base?.config ?? {}), ...(overlay?.config ?? {}) },
  };
  return hasCodexWork(merged) ? merged : undefined;
}

function mergeOpencodeSpec(base: OpencodeSpec | undefined, overlay: OpencodeSpec | undefined): OpencodeSpec | undefined {
  const merged: OpencodeSpec = {
    config: { ...(base?.config ?? {}), ...(overlay?.config ?? {}) },
    skills: [...(base?.skills ?? []), ...(overlay?.skills ?? [])],
    plugins: [...(base?.plugins ?? []), ...(overlay?.plugins ?? [])],
    ...(base?.agent ? { agent: base.agent } : {}),
    ...(overlay?.agent ? { agent: overlay.agent } : {}),
  };
  return hasOpencodeWork(merged) ? merged : undefined;
}

function adapterFromUserHarness(profile: LoadedUserHarness, opts: AdapterOptions): HarnessAdapter {
  const { manifest, profileDir } = profile;
  const env = opts.env ?? process.env;
  const model = opts.model ?? modelFromEnv(manifest.type, env) ?? manifest.model;
  if (manifest.type === "claude-code") {
    const ccOpts: ClaudeCodeAdapterOptions = { name: manifest.name, env };
    if (model) ccOpts.model = model;
    if (manifest.extraArgs?.length) ccOpts.extraArgs = manifest.extraArgs;
    if (manifest.authEnv?.length) ccOpts.authEnv = manifest.authEnv;
    const plugins = resolveClaudePluginSpec(manifest, profileDir);
    if (plugins) ccOpts.plugins = plugins;
    return new ClaudeCodeAdapter(ccOpts);
  }
  if (manifest.type === "codex") {
    const cOpts: CodexAdapterOptions = { name: manifest.name, env };
    if (model) cOpts.model = model;
    if (manifest.extraArgs?.length) cOpts.extraArgs = manifest.extraArgs;
    if (manifest.authEnv?.length) cOpts.authEnv = manifest.authEnv;
    const extensions = resolveCodexExtensionSpec(manifest, profileDir);
    if (extensions) cOpts.extensions = extensions;
    return new CodexAdapter(cOpts);
  }
  if (manifest.type === "kimicode") {
    const kOpts: KimicodeAdapterOptions = { name: manifest.name, env };
    if (model) kOpts.model = model;
    if (manifest.baseUrl) kOpts.baseUrl = manifest.baseUrl;
    if (manifest.providerType) kOpts.providerType = manifest.providerType;
    if (manifest.extraArgs?.length) kOpts.extraArgs = manifest.extraArgs;
    if (manifest.authEnv?.length) kOpts.authEnv = manifest.authEnv;
    return new KimicodeAdapter(kOpts);
  }
  if (manifest.type === "grok") {
    const gOpts: GrokAdapterOptions = { name: manifest.name, env };
    if (model) gOpts.model = model;
    if (manifest.extraArgs?.length) gOpts.extraArgs = manifest.extraArgs;
    if (manifest.authEnv?.length) gOpts.authEnv = manifest.authEnv;
    return new GrokAdapter(gOpts);
  }
  if (manifest.type === "musecode") {
    const mOpts: MusecodeAdapterOptions = { name: manifest.name, env };
    if (model) mOpts.model = model;
    if (manifest.extraArgs?.length) mOpts.extraArgs = manifest.extraArgs;
    if (manifest.authEnv?.length) mOpts.authEnv = manifest.authEnv;
    return new MusecodeAdapter(mOpts);
  }
  if (manifest.type === "antigravity") {
    const aOpts: AntigravityAdapterOptions = { name: manifest.name, env };
    if (model) aOpts.model = model;
    if (manifest.extraArgs?.length) aOpts.extraArgs = manifest.extraArgs;
    if (manifest.authEnv?.length) aOpts.authEnv = manifest.authEnv;
    return new AntigravityAdapter(aOpts);
  }
  if (manifest.type === "custom") {
    // The manifest loader guarantees a validated root command.
    const cOpts: CustomAdapterOptions = { name: manifest.name, command: manifest.command!, effort: manifest.effort };
    if (model) cOpts.model = model;
    if (manifest.authEnv?.length) cOpts.authEnv = manifest.authEnv;
    if (manifest.envFile) cOpts.envFile = resolveProfilePath(profileDir, manifest.envFile);
    return new CustomAdapter(cOpts);
  }
  const oOpts: OpencodeAdapterOptions = { name: manifest.name, env };
  if (model) oOpts.model = model;
  if (manifest.extraArgs?.length) oOpts.extraArgs = manifest.extraArgs;
  if (manifest.authEnv?.length) oOpts.authEnv = manifest.authEnv;
  const spec = resolveOpencodeSpec(manifest, profileDir);
  if (spec) oOpts.spec = spec;
  return new OpencodeAdapter(oOpts);
}
