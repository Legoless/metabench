import { existsSync, lstatSync, readFileSync, readdirSync, statSync } from "node:fs";
import { cp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ClaudeCodeMcpServer, ClaudeCodePluginSpec, ClaudeCodeSkill } from "./claude-code-plugins.js";
import { codexConfigArgs, type CodexExtensionSpec } from "./codex-config.js";
import type { OpencodeSpec } from "./opencode-config.js";
import { credentialBearingUrlValues } from "./secrets.js";
import { expandHome, metabenchHomes, uniquePaths } from "../util/metabench-paths.js";
import { HarnessExecutionSettingsSchema, type HarnessEffort } from "../results/schema.js";

export type UserHarnessType = "antigravity" | "claude-code" | "codex" | "grok" | "kimicode" | "musecode" | "opencode" | "custom";

export const DEFAULT_ALLOW_HOSTS_BY_HARNESS: Record<Exclude<UserHarnessType, "custom">, readonly string[]> = {
  // Antigravity model API, OAuth refresh, and the account/profile eligibility
  // check. Telemetry, feature flags and the auto-updater stay blocked.
  antigravity: [
    "daily-cloudcode-pa.googleapis.com",
    "oauth2.googleapis.com",
    "www.googleapis.com",
    "lh3.googleusercontent.com",
  ],
  "claude-code": ["api.anthropic.com", "platform.claude.com", "claude.ai"],
  codex: ["api.openai.com", "chatgpt.com", "auth.openai.com"],
  grok: ["api.x.ai", "auth.x.ai", "cli-chat-proxy.grok.com"],
  // Kimi profiles use the explicit KIMI_MODEL_* API channel. The model host is
  // derived from its provider/base URL instead of granting subscription hosts.
  kimicode: [],
  // Meta model API plus the Muse Code OAuth host for subscription logins.
  musecode: ["api.meta.ai", "auth.meta.com"],
  opencode: [
    "api.openai.com",
    "api.anthropic.com",
    "openrouter.ai",
    "generativelanguage.googleapis.com",
    "models.opencode.ai",
    "models.dev",
    "api.groq.com",
    "api.x.ai",
    "api.mistral.ai",
    "api.deepseek.com",
    "api.cerebras.ai",
    "api.together.xyz",
    "api.fireworks.ai",
  ],
};

const RESERVED_HARNESS_NAMES = new Set([
  "echo",
  "antigravity",
  "claude-code",
  "codex",
  "grok",
  "kimicode",
  "musecode",
  "opencode",
]);

export interface UserHarnessManifest {
  name: string;
  type: UserHarnessType;
  model?: string;
  // Explicit declaration for custom wrappers; native adapters resolve their controls.
  effort?: HarnessEffort;
  // Kimi env-model endpoint defaults. Caller KIMI_MODEL_* values override them.
  baseUrl?: string;
  providerType?: "kimi" | "openai" | "anthropic";
  // Model/auth hosts allowed by default when a benchmark uses network:model-apis.
  allowHosts?: string[];
  // Locked CLI version for this harness (e.g. "0.160.1"). Baked into the composed
  // agent image (build-arg CLI_VERSION) and recorded as the harness version. Bump
  // it here to upgrade a bundled harness. Falls back to HARNESS_CLI_VERSION.
  version?: string;
  // Custom harness fields. `command` is required when type === "custom";
  // `dockerfile` defaults to "Dockerfile".
  command?: string[];
  dockerfile?: string;
  // Extra host environment-variable names forwarded through the secret env file.
  // MCP env mappings also add their referenced names automatically.
  authEnv?: string[];
  // Custom-only dotenv file. Relative paths resolve from the harness bundle.
  envFile?: string;
  skills?: ClaudeCodeSkill[];
  plugins?: string[];
  marketplaces?: string[];
  mcpServers?: UserHarnessMcpServer[];
  config?: Record<string, unknown>;
  agent?: string;
  extraArgs?: string[];
}

export interface UserHarnessMcpServer extends ClaudeCodeMcpServer {
  bearerTokenEnvVar?: string;
}

export interface LoadedUserHarness {
  manifest: UserHarnessManifest;
  profileDir: string;
  manifestPath: string;
}

export interface CreateUserHarnessOptions {
  name: string;
  type: UserHarnessType;
  model?: string;
  skills?: string[];
  plugins?: string[];
  marketplaces?: string[];
  config?: Record<string, unknown>;
  agent?: string;
  extraArgs?: string[];
  force?: boolean;
  env?: NodeJS.ProcessEnv;
}

export function metabenchHome(env: NodeJS.ProcessEnv = process.env): string {
  return metabenchHomes(env)[0]!;
}

export function userHarnessesDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(metabenchHome(env), "harnesses");
}

export function userHarnessesDirs(env: NodeJS.ProcessEnv = process.env): string[] {
  return metabenchHomes(env).map((home) => join(home, "harnesses"));
}

export function builtInHarnessesDir(): string | undefined {
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  const root = resolve(moduleDir, "..", "..", "harnesses");
  return directoryExists(root) ? root : undefined;
}

export function harnessesDirs(env: NodeJS.ProcessEnv = process.env): string[] {
  const builtInRoot = builtInHarnessesDir();
  return uniquePaths([
    ...userHarnessesDirs(env),
    ...(builtInRoot ? [builtInRoot] : []),
  ]);
}

export function userHarnessProfileDir(name: string, env: NodeJS.ProcessEnv = process.env): string {
  return join(userHarnessesDir(env), name);
}

export function listUserHarnessesSync(env: NodeJS.ProcessEnv = process.env): LoadedUserHarness[] {
  return listHarnessesFromRoots(userHarnessesDirs(env));
}

export function listHarnessProfilesSync(env: NodeJS.ProcessEnv = process.env): LoadedUserHarness[] {
  return listHarnessesFromRoots(harnessesDirs(env));
}

function listHarnessesFromRoots(roots: string[]): LoadedUserHarness[] {
  const seen = new Set<string>();
  const profiles: LoadedUserHarness[] = [];
  for (const root of roots) {
    if (!existsSync(root)) continue;
    for (const name of readdirSync(root)) {
      if (seen.has(name)) continue;
      const profile = loadUserHarnessFromProfileDir(name, join(root, name));
      if (!profile) continue;
      rejectShadowedBuiltIn(profile, root);
      seen.add(name);
      profiles.push(profile);
    }
  }
  return profiles
    .sort((a, b) => a.manifest.name.localeCompare(b.manifest.name));
}

export function loadUserHarnessSync(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
): LoadedUserHarness | undefined {
  return loadHarnessFromRoots(name, userHarnessesDirs(env));
}

export function loadBuiltInHarnessSync(name: string): LoadedUserHarness | undefined {
  const root = builtInHarnessesDir();
  return root ? loadHarnessFromRoots(name, [root]) : undefined;
}

export function loadHarnessProfileSync(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
): LoadedUserHarness | undefined {
  return loadHarnessFromRoots(name, harnessesDirs(env));
}

function loadHarnessFromRoots(name: string, roots: string[]): LoadedUserHarness | undefined {
  for (const root of roots) {
    const loaded = loadUserHarnessFromProfileDir(name, join(root, name));
    if (loaded) {
      rejectShadowedBuiltIn(loaded, root);
      return loaded;
    }
  }
  return undefined;
}

// Built-in factories load their profile from the bundled dir only, so a project
// or user profile reusing a built-in name would be half applied (its egress and
// CLI version, not its model). Reject it instead of silently shadowing.
function rejectShadowedBuiltIn(profile: LoadedUserHarness, root: string): void {
  const name = profile.manifest.name;
  if (root !== builtInHarnessesDir() && isReservedHarnessName(name)) {
    throw new Error(
      `[metabench] harness profile ${profile.manifestPath} uses the reserved built-in name "${name}"; rename it`,
    );
  }
}

function loadUserHarnessFromProfileDir(name: string, profileDir: string): LoadedUserHarness | undefined {
  const manifestPath = join(profileDir, "harness.json");
  if (!existsSync(manifestPath)) return undefined;
  const manifest = parseManifest(readFileSync(manifestPath, "utf8"), manifestPath);
  if (manifest.name !== name) {
    throw new Error(`[metabench] user harness "${name}" manifest name is "${manifest.name}"`);
  }
  return { manifest, profileDir, manifestPath };
}

export function resolveProfilePath(
  profileDir: string,
  path: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const expanded = expandHome(path, env);
  return isAbsolute(expanded) ? expanded : join(profileDir, expanded);
}

export function resolveClaudePluginSpec(
  manifest: UserHarnessManifest,
  profileDir: string,
): ClaudeCodePluginSpec | undefined {
  if (!manifest.marketplaces?.length && !manifest.plugins?.length && !manifest.mcpServers?.length && !manifest.skills?.length) {
    return undefined;
  }
  return {
    marketplaces: resolveMarketplaceSources(manifest.marketplaces, profileDir),
    install: manifest.plugins,
    mcpServers: manifest.mcpServers,
    skills: resolveSkills(manifest.skills, profileDir),
  };
}

export function resolveCodexExtensionSpec(
  manifest: UserHarnessManifest,
  profileDir: string,
): CodexExtensionSpec | undefined {
  if (
    !manifest.marketplaces?.length &&
    !manifest.plugins?.length &&
    !manifest.mcpServers?.length &&
    !manifest.skills?.length &&
    !Object.keys(manifest.config ?? {}).length
  ) {
    return undefined;
  }
  return {
    marketplaces: resolveMarketplaceSources(manifest.marketplaces, profileDir),
    plugins: manifest.plugins,
    mcpServers: manifest.mcpServers,
    skills: resolveSkills(manifest.skills, profileDir),
    config: manifest.config ? stringifyConfigValues(manifest.config) : undefined,
  };
}

export function resolveOpencodeSpec(manifest: UserHarnessManifest, profileDir: string): OpencodeSpec | undefined {
  if (!manifest.plugins?.length && !manifest.skills?.length && !Object.keys(manifest.config ?? {}).length && !manifest.agent) {
    return undefined;
  }
  return {
    config: manifest.config,
    skills: resolveSkills(manifest.skills, profileDir),
    plugins: manifest.plugins,
    agent: manifest.agent,
  };
}

export async function createUserHarnessProfile(opts: CreateUserHarnessOptions): Promise<LoadedUserHarness> {
  validateHarnessName(opts.name);
  if (isReservedHarnessName(opts.name)) {
    throw new Error(`[metabench] user harness name "${opts.name}" conflicts with a built-in harness`);
  }
  const env = opts.env ?? process.env;
  const type = opts.type;
  if (type === "custom") {
    throw new Error(
      "[metabench] a custom harness is authored as a bundle, not scaffolded: create a directory " +
        "harnesses/<name>/ (or under a .metabench home) with a harness.json (type \"custom\", a " +
        "root \"command\", and optional root \"dockerfile\") plus the Dockerfile it names. See the docs.",
    );
  }
  if (type === "kimicode") validateKimicodeCreateOptions(opts);
  if (type === "antigravity" || type === "grok" || type === "musecode") validateCliOnlyCreateOptions(type, opts);
  if (type === "codex" && opts.config) stringifyConfigValues(opts.config);
  const profileDir = userHarnessProfileDir(opts.name, env);
  const manifestPath = join(profileDir, "harness.json");
  if (existsSync(profileDir)) {
    if (!opts.force) {
      throw new Error(`[metabench] user harness "${opts.name}" already exists; pass --overwrite to replace`);
    }
    await rm(profileDir, { recursive: true, force: true });
  }
  await mkdir(profileDir, { recursive: true });

  const marketplaces = await copyLocalMarketplaces(opts.marketplaces ?? [], profileDir);
  const manifest = buildManifest({
    ...opts,
    type,
    marketplaces,
  });
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  return { manifest, profileDir, manifestPath };
}

export async function readJsonConfigOption(pathOrJson: string): Promise<Record<string, unknown>> {
  const text = pathOrJson.trim().startsWith("{") ? pathOrJson : await readFile(expandHome(pathOrJson), "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    throw new Error(`[metabench] --config must be a JSON object or path to one: ${(e as Error).message}`);
  }
  if (!isRecord(parsed) || Array.isArray(parsed)) {
    throw new Error("[metabench] --config must be a JSON object");
  }
  return parsed;
}

function buildManifest(opts: CreateUserHarnessOptions): UserHarnessManifest {
  const base: UserHarnessManifest = {
    name: opts.name,
    type: opts.type,
  };
  if (opts.type !== "custom") base.allowHosts = [...DEFAULT_ALLOW_HOSTS_BY_HARNESS[opts.type]];
  if (opts.model) base.model = opts.model;

  const skills = (opts.skills ?? []).map((source) => ({ source }));
  if (skills.length) base.skills = skills;
  if (opts.type !== "opencode" && opts.marketplaces?.length) base.marketplaces = opts.marketplaces;
  if (opts.type === "codex" && opts.config) base.config = stringifyConfigValues(opts.config);
  if (opts.type === "opencode" && opts.config) base.config = opts.config;
  if (opts.type === "opencode" && opts.agent) base.agent = opts.agent;
  if (opts.extraArgs?.length) base.extraArgs = opts.extraArgs;
  if (opts.plugins?.length) base.plugins = opts.plugins;
  return base;
}

async function copyLocalMarketplaces(sources: string[], profileDir: string): Promise<string[]> {
  const out: string[] = [];
  for (const source of sources) {
    const local = await localDirectoryIfPresent(source);
    if (!local) {
      if (looksPathLike(source)) {
        throw new Error(`[metabench] marketplace path does not exist or is not a directory: ${source}`);
      }
      out.push(source);
      continue;
    }
    const destName = basename(local.replace(/[\\/]+$/, ""));
    const destRel = join("marketplaces", destName);
    const dest = join(profileDir, destRel);
    await mkdir(join(profileDir, "marketplaces"), { recursive: true });
    await cp(local, dest, { recursive: true, force: false, errorOnExist: true, filter: profileCopyFilter });
    out.push(destRel);
  }
  return out;
}

async function localDirectoryIfPresent(source: string): Promise<string | undefined> {
  const path = resolve(expandHome(source));
  try {
    const s = await stat(path);
    return s.isDirectory() ? path : undefined;
  } catch {
    return undefined;
  }
}

function parseManifest(text: string, path: string): UserHarnessManifest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    throw new Error(`[metabench] invalid user harness manifest ${path}: ${(e as Error).message}`);
  }
  if (!isRecord(parsed)) throw new Error(`[metabench] user harness manifest ${path} must be an object`);
  for (const field of ["homeDir", "source", "instructions", "resources", "claude", "codex", "opencode", "custom", "extensions"] as const) {
    if (field in parsed) throw new Error(`[metabench] user harness manifest ${path} uses removed field "${field}"`);
  }
  if (typeof parsed.name !== "string" || !parsed.name.trim()) {
    throw new Error(`[metabench] user harness manifest ${path} needs a non-empty name`);
  }
  validateHarnessName(parsed.name);
  if (!isHarnessType(parsed.type)) {
    throw new Error(`[metabench] user harness manifest ${path} has unsupported type "${String(parsed.type)}"`);
  }
  if (parsed.effort !== undefined && !HarnessExecutionSettingsSchema.shape.effort.safeParse(parsed.effort).success) {
    throw new Error(`[metabench] harness manifest ${path} has an invalid effort declaration`);
  }
  if (
    parsed.allowHosts !== undefined &&
    (!Array.isArray(parsed.allowHosts) || parsed.allowHosts.some((v) => typeof v !== "string"))
  ) {
    throw new Error(`[metabench] user harness manifest ${path} "allowHosts" must be a string[]`);
  }
  if (
    parsed.authEnv !== undefined &&
    (!Array.isArray(parsed.authEnv) || parsed.authEnv.some((v) => typeof v !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(v)))
  ) {
    throw new Error(`[metabench] user harness manifest ${path} "authEnv" must be an environment-variable name string[]`);
  }
  if (parsed.type === "custom") validateCustomManifest(parsed, path);
  if (parsed.type === "kimicode") validateKimicodeManifest(parsed, path);
  if (parsed.type === "antigravity" || parsed.type === "grok" || parsed.type === "musecode") {
    validateCliOnlyManifest(parsed.type, parsed, path);
  }
  return parsed as unknown as UserHarnessManifest;
}

const KIMICODE_UNSUPPORTED_FIELDS = [
  "command",
  "dockerfile",
  "envFile",
  "skills",
  "plugins",
  "marketplaces",
  "mcpServers",
  "config",
  "agent",
] as const;

function validateKimicodeManifest(manifest: Record<string, unknown>, path: string): void {
  const unsupported = KIMICODE_UNSUPPORTED_FIELDS.filter((field) => manifest[field] !== undefined);
  if (unsupported.length > 0) {
    throw new Error(
      `[metabench] kimicode harness manifest ${path} does not support: ${unsupported.join(", ")}`,
    );
  }
  if (manifest.baseUrl !== undefined) {
    if (typeof manifest.baseUrl !== "string" || !manifest.baseUrl.trim()) {
      throw new Error(`[metabench] kimicode harness manifest ${path} "baseUrl" must be a non-empty URL`);
    }
    let url: URL;
    try {
      url = new URL(manifest.baseUrl);
    } catch {
      throw new Error(`[metabench] kimicode harness manifest ${path} "baseUrl" must be a valid URL`);
    }
    if (!["http:", "https:"].includes(url.protocol) || !url.hostname) {
      throw new Error(`[metabench] kimicode harness manifest ${path} "baseUrl" must be an HTTP(S) URL`);
    }
    if (credentialBearingUrlValues(manifest.baseUrl).length > 0) {
      throw new Error(
        `[metabench] kimicode harness manifest ${path} "baseUrl" must not contain credentials; use environment variables`,
      );
    }
  }
  if (
    manifest.providerType !== undefined &&
    (typeof manifest.providerType !== "string" ||
      !["kimi", "openai", "anthropic"].includes(manifest.providerType))
  ) {
    throw new Error(
      `[metabench] kimicode harness manifest ${path} "providerType" must be kimi, openai, or anthropic`,
    );
  }
}

function validateKimicodeCreateOptions(opts: CreateUserHarnessOptions): void {
  const unsupported = [
    ...(opts.skills?.length ? ["--skill"] : []),
    ...(opts.plugins?.length ? ["--plugin"] : []),
    ...(opts.marketplaces?.length ? ["--marketplace"] : []),
    ...(opts.config !== undefined ? ["--config"] : []),
    ...(opts.agent !== undefined ? ["--agent"] : []),
  ];
  if (unsupported.length > 0) {
    throw new Error(
      `[metabench] kimicode harness profiles do not support ${unsupported.join(", ")}; ` +
        "use model, baseUrl, providerType, authEnv, allowHosts, version, and extraArgs only",
    );
  }
}

// Native-binary CLIs (antigravity, grok, musecode) take only model, auth, egress, version and args.
const CLI_ONLY_UNSUPPORTED_FIELDS = [
  "command",
  "dockerfile",
  "envFile",
  "baseUrl",
  "providerType",
  "skills",
  "plugins",
  "marketplaces",
  "mcpServers",
  "config",
  "agent",
] as const;

function validateCliOnlyManifest(
  type: "antigravity" | "grok" | "musecode",
  manifest: Record<string, unknown>,
  path: string,
): void {
  const unsupported = CLI_ONLY_UNSUPPORTED_FIELDS.filter((field) => manifest[field] !== undefined);
  if (unsupported.length > 0) {
    throw new Error(
      `[metabench] ${type} harness manifest ${path} does not support: ${unsupported.join(", ")}`,
    );
  }
}

function validateCliOnlyCreateOptions(type: "antigravity" | "grok" | "musecode", opts: CreateUserHarnessOptions): void {
  const unsupported = [
    ...(opts.skills?.length ? ["--skill"] : []),
    ...(opts.plugins?.length ? ["--plugin"] : []),
    ...(opts.marketplaces?.length ? ["--marketplace"] : []),
    ...(opts.config !== undefined ? ["--config"] : []),
    ...(opts.agent !== undefined ? ["--agent"] : []),
  ];
  if (unsupported.length > 0) {
    throw new Error(
      `[metabench] ${type} harness profiles do not support ${unsupported.join(", ")}; ` +
        "use model, authEnv, allowHosts, version, and extraArgs only",
    );
  }
}

// A custom harness must declare how Metabench invokes it: a non-empty `command`
// argv and an optional Dockerfile path. Validated at load time so a malformed
// bundle fails fast (before any run) instead of at container launch.
function validateCustomManifest(manifest: Record<string, unknown>, path: string): void {
  const command = manifest.command;
  if (!Array.isArray(command) || command.length === 0 || command.some((c) => typeof c !== "string" || !c.trim())) {
    throw new Error(`[metabench] custom harness manifest ${path} "command" must be a non-empty string[]`);
  }
  if (manifest.dockerfile !== undefined) {
    if (typeof manifest.dockerfile !== "string" || !manifest.dockerfile.trim()) {
      throw new Error(`[metabench] custom harness manifest ${path} "dockerfile" must be a non-empty string`);
    }
    // The composed image is built with the profile dir as the Docker context, so
    // the Dockerfile must live inside the bundle. Reject absolute/~/.. paths — they
    // would validate against one location but fail (or escape) at build time.
    const df = manifest.dockerfile;
    if (isAbsolute(df) || df.startsWith("~") || df.split(/[\\/]/).includes("..")) {
      throw new Error(
        `[metabench] custom harness manifest ${path} "dockerfile" must be a bundle-relative path ` +
          "inside the profile dir (no absolute, ~, or .. paths)",
      );
    }
  }
  if (manifest.envFile !== undefined && (typeof manifest.envFile !== "string" || !manifest.envFile.trim())) {
    throw new Error(`[metabench] custom harness manifest ${path} "envFile" must be a non-empty string`);
  }
}

function validateHarnessName(name: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) {
    throw new Error(`[metabench] invalid harness name "${name}"`);
  }
}

function isReservedHarnessName(name: string): boolean {
  return RESERVED_HARNESS_NAMES.has(name) || loadBuiltInHarnessSync(name) !== undefined;
}

export function isHarnessType(v: unknown): v is UserHarnessType {
  return (
    v === "antigravity" ||
    v === "claude-code" ||
    v === "codex" ||
    v === "grok" ||
    v === "kimicode" ||
    v === "musecode" ||
    v === "opencode" ||
    v === "custom"
  );
}

function resolveSkills(
  skills: ClaudeCodeSkill[] | undefined,
  profileDir: string,
): ClaudeCodeSkill[] | undefined {
  return skills?.map((sk) => ({ ...sk, source: resolveProfilePath(profileDir, sk.source) }));
}

function resolveMarketplaceSources(sources: string[] | undefined, profileDir: string): string[] | undefined {
  return sources?.map((source) => {
    if (source.startsWith("marketplaces/") || looksPathLike(source)) return resolveProfilePath(profileDir, source);
    return source;
  });
}

function stringifyConfigValues(config: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(config)) out[k] = typeof v === "string" ? v : JSON.stringify(v);
  codexConfigArgs(out);
  return out;
}

function looksPathLike(source: string): boolean {
  return (
    source.startsWith(".") ||
    source.startsWith("/") ||
    source.startsWith("~/") ||
    source.startsWith("~\\") ||
    source.includes("\\")
  );
}

function directoryExists(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function profileCopyFilter(source: string): boolean {
  try {
    const s = lstatSync(source);
    return !s.isSocket() && !s.isFIFO() && basename(source) !== ".DS_Store";
  } catch {
    return true;
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}
