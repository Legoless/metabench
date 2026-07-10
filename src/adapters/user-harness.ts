import { existsSync, lstatSync, readFileSync, readdirSync, statSync } from "node:fs";
import { cp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ClaudeCodeMcpServer, ClaudeCodePluginSpec, ClaudeCodeSkill } from "./claude-code-plugins.js";
import type { CodexExtensionSpec } from "./codex-config.js";
import type { OpencodeSpec } from "./opencode-config.js";
import { expandHome, metabenchHomes, uniquePaths } from "../util/metabench-paths.js";

export const USER_HARNESS_SCHEMA = "metabench/harness/v1" as const;

export type UserHarnessType = "claude-code" | "codex" | "opencode" | "custom";

export const DEFAULT_ALLOW_HOSTS_BY_HARNESS: Record<Exclude<UserHarnessType, "custom">, readonly string[]> = {
  "claude-code": ["api.anthropic.com", "platform.claude.com", "claude.ai"],
  codex: ["api.openai.com", "chatgpt.com", "auth.openai.com"],
  opencode: [
    "api.openai.com",
    "api.anthropic.com",
    "openrouter.ai",
    "generativelanguage.googleapis.com",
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

// A fully custom, self-contained harness. Unlike the CLI-typed harnesses (which
// layer a known npm CLI onto the benchmark image), a custom harness ships its own
// Dockerfile: Metabench builds the composed agent image FROM that Dockerfile and
// runs `command` inside it. Grading is unchanged (the benchmark's respond/judge).
export interface CustomHarnessSpec {
  // Path to the bundled Dockerfile, relative to the profile dir (default
  // "Dockerfile"). It MUST declare `ARG BASE_IMAGE` and `FROM ${BASE_IMAGE}` so
  // the agent image layers on the benchmark's agent-stage image, exactly like the
  // built-in CLI harnesses (`harness validate` checks this).
  dockerfile?: string;
  // The argv run inside the composed agent container (working dir /workspace,
  // with the workspace copied into the runtime image). The prompt is piped to the CLI's stdin, or — if any
  // token equals "{{PROMPT}}" — substituted in place of that token (stdin stays
  // closed). The CLI must print the metabench completion JSON block to stdout.
  command: string[];
  // Env var names forwarded (as secrets) into the agent container, e.g. an API key.
  authEnv?: string[];
  // Model hosts to allow for restricted network modes (model-apis/none). Without
  // these a custom harness has no default egress in restricted modes.
  allowHosts?: string[];
}

const RESERVED_HARNESS_NAMES = new Set(["echo", "claude-code", "claude-code-ruflo", "codex", "opencode"]);

export interface UserHarnessManifest {
  schema: typeof USER_HARNESS_SCHEMA;
  name: string;
  type: UserHarnessType;
  model?: string;
  // Model/auth hosts allowed by default when a benchmark uses network:model-apis.
  allowHosts?: string[];
  // Locked CLI version for this harness (e.g. "0.142.5"). Baked into the composed
  // agent image (build-arg CLI_VERSION) and recorded as the harness version. Bump
  // it here to upgrade a bundled harness. Falls back to HARNESS_CLI_VERSION.
  version?: string;
  skills?: ClaudeCodeSkill[];
  extensions?: UserHarnessExtensions;
  plugins?: string[];
  // Present only when type === "custom".
  custom?: CustomHarnessSpec;
}

export interface UserHarnessMcpServer extends ClaudeCodeMcpServer {
  bearerTokenEnvVar?: string;
}

export interface UserHarnessExtensions {
  marketplaces?: string[];
  mcpServers?: UserHarnessMcpServer[];
  config?: Record<string, unknown>;
  agent?: string;
  extraArgs?: string[];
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

export function listBuiltInHarnessesSync(): LoadedUserHarness[] {
  const root = builtInHarnessesDir();
  return root ? listHarnessesFromRoots([root]) : [];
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
    if (loaded) return loaded;
  }
  return undefined;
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

export function resolveProfilePath(profileDir: string, path: string): string {
  const expanded = expandHome(path);
  return isAbsolute(expanded) ? expanded : join(profileDir, expanded);
}

export function resolveClaudePluginSpec(
  manifest: UserHarnessManifest,
  profileDir: string,
): ClaudeCodePluginSpec | undefined {
  const spec = manifest.extensions;
  if (!spec?.marketplaces?.length && !manifest.plugins?.length && !spec?.mcpServers?.length && !manifest.skills?.length) {
    return undefined;
  }
  return {
    marketplaces: resolveMarketplaceSources(spec?.marketplaces, profileDir),
    install: manifest.plugins,
    mcpServers: spec?.mcpServers,
    skills: resolveSkills(manifest.skills, profileDir),
  };
}

export function resolveCodexExtensionSpec(
  manifest: UserHarnessManifest,
  profileDir: string,
): CodexExtensionSpec | undefined {
  const spec = manifest.extensions;
  if (
    !spec?.marketplaces?.length &&
    !manifest.plugins?.length &&
    !spec?.mcpServers?.length &&
    !manifest.skills?.length &&
    !Object.keys(spec?.config ?? {}).length
  ) {
    return undefined;
  }
  return {
    marketplaces: resolveMarketplaceSources(spec?.marketplaces, profileDir),
    plugins: manifest.plugins,
    mcpServers: spec?.mcpServers,
    skills: resolveSkills(manifest.skills, profileDir),
    config: spec?.config ? stringifyConfigValues(spec.config) : undefined,
  };
}

export function resolveOpencodeSpec(manifest: UserHarnessManifest, profileDir: string): OpencodeSpec | undefined {
  const spec = manifest.extensions;
  if (!manifest.plugins?.length && !manifest.skills?.length && !Object.keys(spec?.config ?? {}).length && !spec?.agent) {
    return undefined;
  }
  return {
    config: spec?.config,
    skills: resolveSkills(manifest.skills, profileDir),
    plugins: manifest.plugins,
    agent: spec?.agent,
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
        "\"custom.command\", and \"custom.dockerfile\") plus the Dockerfile it names. See the docs.",
    );
  }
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
    schema: USER_HARNESS_SCHEMA,
    name: opts.name,
    type: opts.type,
  };
  if (opts.type !== "custom") base.allowHosts = [...DEFAULT_ALLOW_HOSTS_BY_HARNESS[opts.type]];
  if (opts.model) base.model = opts.model;

  const skills = (opts.skills ?? []).map((source) => ({ source }));
  if (skills.length) base.skills = skills;
  const extensions: UserHarnessExtensions = {};
  if (opts.type !== "opencode" && opts.marketplaces?.length) extensions.marketplaces = opts.marketplaces;
  if (opts.type === "codex" && opts.config) extensions.config = stringifyConfigValues(opts.config);
  if (opts.type === "opencode" && opts.config) extensions.config = opts.config;
  if (opts.type === "opencode" && opts.agent) extensions.agent = opts.agent;
  if (opts.extraArgs?.length) extensions.extraArgs = opts.extraArgs;
  if (Object.keys(extensions).length) base.extensions = extensions;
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
  if (parsed.schema !== USER_HARNESS_SCHEMA) {
    throw new Error(`[metabench] user harness manifest ${path} has unsupported schema`);
  }
  for (const field of ["homeDir", "source", "instructions", "resources", "claude", "codex", "opencode"] as const) {
    if (field in parsed) throw new Error(`[metabench] user harness manifest ${path} uses removed field "${field}"`);
  }
  if (typeof parsed.name !== "string" || !parsed.name.trim()) {
    throw new Error(`[metabench] user harness manifest ${path} needs a non-empty name`);
  }
  validateHarnessName(parsed.name);
  if (!isHarnessType(parsed.type)) {
    throw new Error(`[metabench] user harness manifest ${path} has unsupported type "${String(parsed.type)}"`);
  }
  if (parsed.extensions !== undefined && !isRecord(parsed.extensions)) {
    throw new Error(`[metabench] user harness manifest ${path} "extensions" must be an object`);
  }
  if (isRecord(parsed.extensions)) {
    for (const field of ["skills", "plugins"] as const) {
      if (field in parsed.extensions) {
        throw new Error(`[metabench] user harness manifest ${path} uses removed field "extensions.${field}"`);
      }
    }
  }
  if (
    parsed.allowHosts !== undefined &&
    (!Array.isArray(parsed.allowHosts) || parsed.allowHosts.some((v) => typeof v !== "string"))
  ) {
    throw new Error(`[metabench] user harness manifest ${path} "allowHosts" must be a string[]`);
  }
  if (parsed.type === "custom") validateCustomSpec(parsed.custom, path);
  return parsed as unknown as UserHarnessManifest;
}

// A custom harness must declare how Metabench invokes it: a non-empty `command`
// argv and an optional Dockerfile path. Validated at load time so a malformed
// bundle fails fast (before any run) instead of at container launch.
function validateCustomSpec(custom: unknown, path: string): void {
  if (!isRecord(custom)) {
    throw new Error(`[metabench] custom harness manifest ${path} needs a "custom" object with a "command"`);
  }
  const command = custom.command;
  if (!Array.isArray(command) || command.length === 0 || command.some((c) => typeof c !== "string" || !c.trim())) {
    throw new Error(`[metabench] custom harness manifest ${path} "custom.command" must be a non-empty string[]`);
  }
  if (custom.dockerfile !== undefined) {
    if (typeof custom.dockerfile !== "string" || !custom.dockerfile.trim()) {
      throw new Error(`[metabench] custom harness manifest ${path} "custom.dockerfile" must be a non-empty string`);
    }
    // The composed image is built with the profile dir as the Docker context, so
    // the Dockerfile must live inside the bundle. Reject absolute/~/.. paths — they
    // would validate against one location but fail (or escape) at build time.
    const df = custom.dockerfile;
    if (isAbsolute(df) || df.startsWith("~") || df.split(/[\\/]/).includes("..")) {
      throw new Error(
        `[metabench] custom harness manifest ${path} "custom.dockerfile" must be a bundle-relative path ` +
          "inside the profile dir (no absolute, ~, or .. paths)",
      );
    }
  }
  for (const [field, value] of [["authEnv", custom.authEnv], ["allowHosts", custom.allowHosts]] as const) {
    if (value !== undefined && (!Array.isArray(value) || value.some((v) => typeof v !== "string"))) {
      throw new Error(`[metabench] custom harness manifest ${path} "custom.${field}" must be a string[]`);
    }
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

function isHarnessType(v: unknown): v is UserHarnessType {
  return v === "claude-code" || v === "codex" || v === "opencode" || v === "custom";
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
