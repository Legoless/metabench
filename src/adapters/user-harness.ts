import { existsSync, lstatSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { ClaudeCodePluginSpec, ClaudeCodeSkill } from "./claude-code-plugins.js";
import type { CodexExtensionSpec } from "./codex-config.js";
import type { OpencodeSpec } from "./opencode-config.js";
import { expandHome, metabenchHomes, uniquePaths, userHome } from "../util/metabench-paths.js";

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
// Keyed only by the CLI harness types that support `--from-local` home copies;
// opencode uses a different layout and custom harnesses ship their own image.
const PORTABLE_HOME_TOP_LEVEL: Record<Exclude<UserHarnessType, "opencode" | "custom">, Set<string>> = {
  "claude-code": new Set([
    ".credentials.json",
    "CLAUDE.md",
    "AGENTS.md",
    "settings.json",
    "settings.local.json",
    "agents",
    "commands",
    "hooks.json",
    "mcp_servers.json",
    "plugins",
    "skills",
  ]),
  codex: new Set([
    ".codex-global-state.json",
    ".omx",
    "AGENTS.md",
    "MEMORY.md",
    "agents",
    "auth.json",
    "config.toml",
    "hooks.json",
    "installation_id",
    "memory",
    "plugins",
    "prompts",
    "skills",
    "version.json",
  ]),
};
const PORTABLE_PLUGIN_SKIP = new Set([".plugin-appserver", ".remote-plugin-install-staging"]);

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
  // A copied or hand-authored harness home/config dir, relative to the profile
  // dir by default. Mounted as CLAUDE_CONFIG_DIR / CODEX_HOME / opencode home.
  homeDir?: string;
  source?: {
    kind: "local";
    path: string;
    copied_to: string;
  };
  instructions?: {
    claudeMd?: string;
    agentsMd?: string;
  };
  resources?: {
    // Resource-backed profile layout. This lets a harness bundle keep its
    // runtime home and instruction files under one directory such as ".claude".
    homeDir?: string;
    instructions?: {
      claudeMd?: string;
      agentsMd?: string;
    };
    files?: string[];
  };
  claude?: {
    plugins?: ClaudeCodePluginSpec;
    extraArgs?: string[];
  };
  codex?: {
    extensions?: CodexExtensionSpec;
    extraArgs?: string[];
  };
  opencode?: {
    spec?: OpencodeSpec;
    extraArgs?: string[];
  };
  // Present only when type === "custom".
  custom?: CustomHarnessSpec;
}

export interface LoadedUserHarness {
  manifest: UserHarnessManifest;
  profileDir: string;
  manifestPath: string;
}

export interface DetectedLocalHarnessSource {
  type: UserHarnessType;
  path: string;
  defaultName: string;
}

export interface CreateUserHarnessOptions {
  name: string;
  type?: UserHarnessType;
  fromLocal?: string | true;
  model?: string;
  skills?: string[];
  plugins?: string[];
  marketplaces?: string[];
  config?: Record<string, unknown>;
  agent?: string;
  extraArgs?: string[];
  claudeMd?: string;
  agentsMd?: string;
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

export function detectLocalHarnessSources(env: NodeJS.ProcessEnv = process.env): DetectedLocalHarnessSource[] {
  const home = userHome(env);
  return [
    { type: "claude-code" as const, path: join(home, ".claude"), defaultName: "claude-code-local" },
    { type: "codex" as const, path: join(home, ".codex"), defaultName: "codex-local" },
    { type: "opencode" as const, path: join(home, ".config", "opencode"), defaultName: "opencode-local" },
  ].filter((candidate) => directoryExists(candidate.path));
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

export function userHarnessHomeDir(manifest: UserHarnessManifest): string | undefined {
  return manifest.homeDir ?? manifest.resources?.homeDir;
}

export function resolveClaudePluginSpec(
  spec: ClaudeCodePluginSpec | undefined,
  profileDir: string,
): ClaudeCodePluginSpec | undefined {
  if (!spec) return undefined;
  return {
    ...spec,
    marketplaces: resolveMarketplaceSources(spec.marketplaces, profileDir),
    skills: resolveSkills(spec.skills, profileDir),
  };
}

export function resolveCodexExtensionSpec(
  spec: CodexExtensionSpec | undefined,
  profileDir: string,
): CodexExtensionSpec | undefined {
  if (!spec) return undefined;
  return {
    ...spec,
    marketplaces: resolveMarketplaceSources(spec.marketplaces, profileDir),
    skills: resolveSkills(spec.skills, profileDir),
  };
}

export function resolveOpencodeSpec(spec: OpencodeSpec | undefined, profileDir: string): OpencodeSpec | undefined {
  if (!spec) return undefined;
  return { ...spec, skills: resolveSkills(spec.skills, profileDir) };
}

export function loadProfileInstructions(profile: LoadedUserHarness): string | undefined {
  const parts: string[] = [];
  const add = (label: string, path: string | undefined): void => {
    if (!path) return;
    const text = readFileSync(resolveProfilePath(profile.profileDir, path), "utf8").trim();
    if (text) parts.push(`## ${label}\n${text}`);
  };
  const instructions = profile.manifest.instructions ?? profile.manifest.resources?.instructions;
  add("CLAUDE.md", instructions?.claudeMd);
  add("AGENTS.md", instructions?.agentsMd);
  return parts.length ? `# Harness Profile Instructions\n\n${parts.join("\n\n")}` : undefined;
}

export async function createUserHarnessProfile(opts: CreateUserHarnessOptions): Promise<LoadedUserHarness> {
  validateHarnessName(opts.name);
  if (isReservedHarnessName(opts.name)) {
    throw new Error(`[metabench] user harness name "${opts.name}" conflicts with a built-in harness`);
  }
  const env = opts.env ?? process.env;
  const type = resolveCreateType(opts);
  if (type === "custom") {
    throw new Error(
      "[metabench] a custom harness is authored as a bundle, not scaffolded: create a directory " +
        "harnesses/<name>/ (or under a .metabench home) with a harness.json (type \"custom\", a " +
        "\"custom.command\", and \"custom.dockerfile\") plus the Dockerfile it names. See the docs.",
    );
  }
  const profileDir = userHarnessProfileDir(opts.name, env);
  const manifestPath = join(profileDir, "harness.json");
  const homeDir = join(profileDir, "home");

  if (existsSync(profileDir)) {
    if (!opts.force) {
      throw new Error(`[metabench] user harness "${opts.name}" already exists; pass --overwrite to replace`);
    }
    await rm(profileDir, { recursive: true, force: true });
  }
  await mkdir(profileDir, { recursive: true });

  const marketplaces = await copyLocalMarketplaces(opts.marketplaces ?? [], profileDir);
  let manifestHomeDir: string | undefined;
  let source: UserHarnessManifest["source"];
  const instructions: UserHarnessManifest["instructions"] = {};
  if (opts.fromLocal) {
    const localPath = resolveLocalSource(type, opts.fromLocal, env);
    await assertDirectory(localPath, "--from-local");
    const copiedTo = await copyLocalHarnessHome(type, localPath, homeDir);
    manifestHomeDir = "home";
    source = { kind: "local", path: localPath, copied_to: copiedTo };
  }

  const claudeMd = await copyInstructionFile(opts.claudeMd, "CLAUDE.md", profileDir);
  if (claudeMd) instructions.claudeMd = claudeMd.profilePath;
  const agentsMd = await copyInstructionFile(opts.agentsMd, "AGENTS.md", profileDir);
  if (agentsMd) instructions.agentsMd = agentsMd.profilePath;

  const manifest = buildManifest({
    ...opts,
    type,
    homeDir: manifestHomeDir,
    source,
    marketplaces,
    instructions: Object.keys(instructions).length ? instructions : undefined,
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

export async function copyProfileTemplateToTemp(templateDir: string, prefix: string): Promise<string> {
  const dest = await mkdtemp(join(tmpdir(), prefix));
  await cp(templateDir, dest, { recursive: true, filter: profileCopyFilter });
  process.once("exit", () => {
    try {
      rmSync(dest, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  });
  return dest;
}

function buildManifest(
  opts: CreateUserHarnessOptions & {
    type: UserHarnessType;
    homeDir?: string;
    source?: UserHarnessManifest["source"];
    instructions?: UserHarnessManifest["instructions"];
  },
): UserHarnessManifest {
  const base: UserHarnessManifest = {
    schema: USER_HARNESS_SCHEMA,
    name: opts.name,
    type: opts.type,
  };
  if (opts.type !== "custom") base.allowHosts = [...DEFAULT_ALLOW_HOSTS_BY_HARNESS[opts.type]];
  if (opts.model) base.model = opts.model;
  if (opts.homeDir) base.homeDir = opts.homeDir;
  if (opts.source) base.source = opts.source;
  if (opts.instructions) base.instructions = opts.instructions;

  const skills = (opts.skills ?? []).map((source) => ({ source }));
  if (opts.type === "claude-code") {
    const plugins: ClaudeCodePluginSpec = {};
    if (opts.marketplaces?.length) plugins.marketplaces = opts.marketplaces;
    if (opts.plugins?.length) plugins.install = opts.plugins;
    if (skills.length) plugins.skills = skills;
    if (Object.keys(plugins).length || opts.extraArgs?.length) {
      base.claude = {};
      if (Object.keys(plugins).length) base.claude.plugins = plugins;
      if (opts.extraArgs?.length) base.claude.extraArgs = opts.extraArgs;
    }
  }
  if (opts.type === "codex") {
    const extensions: CodexExtensionSpec = {};
    if (opts.marketplaces?.length) extensions.marketplaces = opts.marketplaces;
    if (opts.plugins?.length) extensions.plugins = opts.plugins;
    if (skills.length) extensions.skills = skills;
    if (opts.config) extensions.config = stringifyConfigValues(opts.config);
    if (Object.keys(extensions).length || opts.extraArgs?.length) {
      base.codex = {};
      if (Object.keys(extensions).length) base.codex.extensions = extensions;
      if (opts.extraArgs?.length) base.codex.extraArgs = opts.extraArgs;
    }
  }
  if (opts.type === "opencode") {
    const spec: OpencodeSpec = {};
    if (opts.config) spec.config = opts.config;
    if (skills.length) spec.skills = skills;
    if (opts.plugins?.length) spec.plugins = opts.plugins;
    if (opts.agent) spec.agent = opts.agent;
    if (Object.keys(spec).length || opts.extraArgs?.length) {
      base.opencode = {};
      if (Object.keys(spec).length) base.opencode.spec = spec;
      if (opts.extraArgs?.length) base.opencode.extraArgs = opts.extraArgs;
    }
  }
  return base;
}

async function copyInstructionFile(
  sourcePath: string | undefined,
  destName: "CLAUDE.md" | "AGENTS.md",
  profileDir: string,
): Promise<{ profilePath: string } | undefined> {
  if (!sourcePath) return undefined;
  const source = resolve(expandHome(sourcePath));
  await stat(source);
  await cp(source, join(profileDir, destName));
  return { profilePath: destName };
}

async function copyLocalHarnessHome(
  type: UserHarnessType,
  localPath: string,
  homeDir: string,
): Promise<string> {
  if (type !== "opencode") {
    await cp(localPath, homeDir, {
      recursive: true,
      force: false,
      errorOnExist: true,
      filter: createProfileCopyFilter(type, localPath),
    });
    return "home";
  }
  const configDest = join(homeDir, "config", "opencode");
  await mkdir(join(homeDir, "config"), { recursive: true });
  await cp(localPath, configDest, {
    recursive: true,
    force: false,
    errorOnExist: true,
    filter: createProfileCopyFilter(type, localPath),
  });
  const configJson = join(localPath, "opencode.json");
  if (existsSync(configJson)) await cp(configJson, join(homeDir, "opencode.json"));
  return "home/config/opencode";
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

function resolveCreateType(opts: CreateUserHarnessOptions): UserHarnessType {
  if (opts.type) return opts.type;
  if (typeof opts.fromLocal === "string") {
    const inferred = inferTypeFromLocalPath(opts.fromLocal);
    if (inferred) return inferred;
  }
  throw new Error("[metabench] --type is required unless --from-dir/--from-local points at .claude, .codex, or opencode");
}

function resolveLocalSource(type: UserHarnessType, fromLocal: string | true, env: NodeJS.ProcessEnv): string {
  if (fromLocal !== true) return resolve(expandHome(fromLocal, env));
  const home = userHome(env);
  if (type === "claude-code") return join(home, ".claude");
  if (type === "codex") return join(home, ".codex");
  return join(home, ".config", "opencode");
}

function inferTypeFromLocalPath(path: string): UserHarnessType | undefined {
  const base = basename(path.replace(/[\\/]+$/, ""));
  if (base === ".claude" || base === "claude") return "claude-code";
  if (base === ".codex" || base === "codex") return "codex";
  if (base === "opencode") return "opencode";
  return undefined;
}

async function assertDirectory(path: string, label: string): Promise<void> {
  let s;
  try {
    s = await stat(path);
  } catch {
    throw new Error(`[metabench] ${label} directory does not exist: ${path}`);
  }
  if (!s.isDirectory()) throw new Error(`[metabench] ${label} is not a directory: ${path}`);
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
  if (typeof parsed.name !== "string" || !parsed.name.trim()) {
    throw new Error(`[metabench] user harness manifest ${path} needs a non-empty name`);
  }
  validateHarnessName(parsed.name);
  if (!isHarnessType(parsed.type)) {
    throw new Error(`[metabench] user harness manifest ${path} has unsupported type "${String(parsed.type)}"`);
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

function createProfileCopyFilter(type: UserHarnessType, root: string): (source: string) => boolean {
  return (source: string): boolean => {
    if (!profileCopyFilter(source)) return false;
    // opencode/custom don't use the portable-home allowlist (custom never reaches
    // here — createUserHarnessProfile rejects it before any copy).
    if (type === "opencode" || type === "custom") return true;
    const rel = relative(root, source);
    if (!rel) return true;
    const parts = rel.split(sep);
    const top = parts[0];
    if (!top || !PORTABLE_HOME_TOP_LEVEL[type].has(top)) return false;
    if (top === "plugins" && parts.length > 1 && PORTABLE_PLUGIN_SKIP.has(parts[1]!)) return false;
    return true;
  };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}
