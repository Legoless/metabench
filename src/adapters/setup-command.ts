import { randomBytes } from "node:crypto";
import { chmod, cp, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { forgetCleanupArtifact, journalCleanupArtifact } from "../runner/cleanup.js";
import type { DockerImageIdentity } from "../runner/docker.js";
import { exec, type ExecResult } from "../util/exec.js";
import { formatDockerEnvFile, removeDockerContainer } from "./launch.js";
import {
  credentialBearingUrlValues,
  isSafeRawSecret,
  isSensitiveName,
  registerCredentialFile,
  SecretRegistry,
} from "./secrets.js";

export interface SetupCommandSpec {
  hostBin: string;
  containerBin: string;
  args: string[];
  home: { hostDir: string; containerDir: string };
  env: Record<string, string>;
  secretEnv?: Record<string, string>;
  image?: DockerImageIdentity;
  input?: string;
  timeoutMs: number;
  redactions?: readonly string[];
  credentialFiles?: readonly string[];
  containerName?: string;
}

type Exec = typeof exec;

function currentDockerUser(): string | undefined {
  if (typeof process.getuid !== "function" || typeof process.getgid !== "function") return undefined;
  const uid = process.getuid();
  const gid = process.getgid();
  return uid === 0 ? undefined : `${uid}:${gid}`;
}

function selectedProcessEnv(keys: readonly string[], env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const key of keys) if (env[key] !== undefined) out[key] = env[key];
  return out;
}

const PROCESS_ENV = ["PATH", "TMPDIR", "TEMP", "TMP", "LANG", "LC_ALL", "SYSTEMROOT"] as const;
const DOCKER_ENV = [
  ...PROCESS_ENV,
  "HOME",
  "DOCKER_HOST",
  "DOCKER_CONTEXT",
  "DOCKER_CONFIG",
  "DOCKER_CERT_PATH",
  "DOCKER_TLS_VERIFY",
  "XDG_RUNTIME_DIR",
] as const;

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ENV_REFERENCE = /^\$(?:[A-Za-z_][A-Za-z0-9_]*|\{[A-Za-z_][A-Za-z0-9_]*\})$/;
const CODEX_BEARER_ENV_FLAG = "--bearer-token-env-var";
const CODEX_STDIN_LOGIN_FLAGS = new Set(["--with-api-key", "--with-access-token"]);
const NON_SECRET_ENV_KEYS = new Set([
  "ANTHROPIC_BASE_URL",
  "OPENAI_BASE_URL",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
]);
const NON_SECRET_TOKEN_NAME =
  /^(?:max|min|input|output|cached|cache|reasoning|prompt|completion|total|estimated)(?:[_-][a-z0-9]+)*[_-]?tokens?$/i;
const CREDENTIAL_LITERALS = [
  /\b(?:bearer|basic)\s+[A-Za-z0-9._~+/=-]{4,}/i,
  /\b(?:sk|rk|pk)[-_][A-Za-z0-9_-]{8,}\b/i,
  /\bgh[pousr]_[A-Za-z0-9_]{8,}\b/i,
  /\bgithub_pat_[A-Za-z0-9_]{8,}\b/i,
  /\bglpat-[A-Za-z0-9_-]{8,}\b/i,
  /\bxox[baprs]-[A-Za-z0-9-]{8,}\b/i,
  /\bnpm_[A-Za-z0-9]{8,}\b/i,
  /\bAIza[0-9A-Za-z_-]{20,}\b/,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/,
  /-----BEGIN [^-]*PRIVATE KEY-----/,
] as const;
const SETUP_ARGV_ERROR =
  "setup command rejected: literal credentials cannot be placed in process/container argv; " +
  "use secretEnv or an environment-variable reference";

function rejectUnsafeSetupArgv(): never {
  throw new Error(SETUP_ARGV_ERROR);
}

function decoded(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function containsKnownSecret(value: string, secretValues: readonly string[]): boolean {
  const clear = decoded(value);
  return secretValues.some((secret) => secret.length > 0 && (value.includes(secret) || clear.includes(secret)));
}

function isCredentialName(value: string): boolean {
  const name = value.replace(/^-+/, "");
  return !NON_SECRET_TOKEN_NAME.test(name) && (
    isSensitiveName(name) || /(?:^|[_-])(?:sig|signature)(?:s|[_-]?value)?$/i.test(name)
  );
}

function isCredentialLiteral(value: string): boolean {
  const clear = decoded(value);
  return CREDENTIAL_LITERALS.some((pattern) => pattern.test(value) || pattern.test(clear));
}

function hasUnsafeSensitiveAssignment(value: string, allowEnvReference: boolean): boolean {
  const pattern = /(?<![A-Za-z0-9_.-])["']?(-{0,2}[A-Za-z_][A-Za-z0-9_.-]*)["']?\s*(?:=|:)\s*/g;
  for (let matched = pattern.exec(value); matched; matched = pattern.exec(value)) {
    if (!isCredentialName(matched[1]!)) continue;
    if (allowEnvReference && ENV_REFERENCE.test(value.slice(pattern.lastIndex))) continue;
    return true;
  }
  return false;
}

function assertSafeUrl(value: string, secretValues: readonly string[]): void {
  const matched = /[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s]+/.exec(value);
  if (!matched) return;
  let url: URL;
  try {
    url = new URL(matched[0]);
  } catch {
    rejectUnsafeSetupArgv();
  }
  if (url.username || url.password || url.search) rejectUnsafeSetupArgv();

  const fragment = decoded(url.hash.slice(1));
  if (!fragment) return;
  if (containsKnownSecret(fragment, secretValues) || isCredentialLiteral(fragment)) rejectUnsafeSetupArgv();
  if (hasUnsafeSensitiveAssignment(fragment, false)) rejectUnsafeSetupArgv();
  if (fragment.includes("=") || fragment.includes("&")) {
    for (const [key, entry] of new URLSearchParams(fragment.replace(/^\?/, ""))) {
      if (isCredentialName(key) || containsKnownSecret(entry, secretValues) || isCredentialLiteral(entry)) {
        rejectUnsafeSetupArgv();
      }
    }
  }
}

function assertSafeArgument(value: string, secretValues: readonly string[]): void {
  if (containsKnownSecret(value, secretValues)) rejectUnsafeSetupArgv();
  assertSafeUrl(value, secretValues);
  if (hasUnsafeSensitiveAssignment(value, true)) rejectUnsafeSetupArgv();
  if (isCredentialLiteral(value)) rejectUnsafeSetupArgv();
}

function setupSecretEnvEntries(env: Record<string, string>): Array<{ key: string; value: string }> {
  const entries: Array<{ key: string; value: string }> = [];
  for (const [key, value] of Object.entries(env)) {
    const urlSecrets = credentialBearingUrlValues(value);
    if (urlSecrets.length > 0) {
      for (const secret of urlSecrets) entries.push({ key, value: secret });
    } else if (!NON_SECRET_ENV_KEYS.has(key)) {
      entries.push({ key, value });
    }
  }
  return entries;
}

function assertSafeSetupCommand(spec: SetupCommandSpec): void {
  const secretValues = setupSecretEnvEntries(spec.secretEnv ?? {}).map((entry) => entry.value);
  for (const [key, value] of Object.entries(spec.env)) {
    if (isCredentialName(key)) rejectUnsafeSetupArgv();
    assertSafeArgument(value, secretValues);
  }
  for (let index = 0; index < spec.args.length; index += 1) {
    const value = spec.args[index]!;
    assertSafeArgument(value, secretValues);
    const next = spec.args[index + 1];
    if (value === CODEX_BEARER_ENV_FLAG) {
      if (!next || !ENV_NAME.test(next)) rejectUnsafeSetupArgv();
      continue;
    }
    if (value.startsWith(`${CODEX_BEARER_ENV_FLAG}=`)) {
      if (!ENV_NAME.test(value.slice(CODEX_BEARER_ENV_FLAG.length + 1))) rejectUnsafeSetupArgv();
      continue;
    }
    if (CODEX_STDIN_LOGIN_FLAGS.has(value)) {
      if (spec.args[0] !== "login" || spec.input === undefined) rejectUnsafeSetupArgv();
      continue;
    }
    const flag = /^--?([A-Za-z_][A-Za-z0-9_.-]*)$/.exec(value);
    if (flag && isCredentialName(flag[1]!)) {
      if (!next || !ENV_REFERENCE.test(next)) rejectUnsafeSetupArgv();
    }
  }
}

export function buildSetupDockerArgs(spec: SetupCommandSpec, name: string, secretEnvFile?: string): string[] {
  assertSafeSetupCommand(spec);
  if (!spec.image) throw new Error("containerized setup requires a composed harness image");
  if (Object.keys(spec.secretEnv ?? {}).length > 0 && !secretEnvFile) {
    throw new Error("containerized setup with secretEnv requires a docker env-file path");
  }
  const args = ["run", "-i", "--name", name, "--entrypoint", spec.containerBin];
  if (secretEnvFile) args.push("--env-file", secretEnvFile);
  const user = currentDockerUser();
  if (user) args.push("--user", user);
  args.push(
    "-v", `${spec.home.hostDir}:${spec.home.containerDir}:rw`,
    "-w", spec.home.containerDir,
    "-e", `HOME=${spec.home.containerDir}`,
  );
  for (const [key, value] of Object.entries(spec.env)) args.push("-e", `${key}=${value}`);
  args.push(spec.image.ref, ...spec.args);
  return args;
}

async function secretEnvFile(env: Record<string, string>): Promise<{ path: string; cleanup(): Promise<void> } | undefined> {
  if (Object.keys(env).length === 0) return undefined;
  const dir = await mkdtemp(join(tmpdir(), "metabench-setup-env-"));
  // Journaled for the same reason as the harness env file: it carries auth env.
  const artifact = { kind: "path", ref: dir, action: "remove" } as const;
  journalCleanupArtifact(artifact);
  try {
    const path = join(dir, "env");
    await writeFile(path, formatDockerEnvFile(env), { encoding: "utf8", mode: 0o600 });
    await chmod(path, 0o600);
    return {
      path,
      cleanup: async () => {
        await rm(dir, { recursive: true, force: true });
        forgetCleanupArtifact(artifact);
      },
    };
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    forgetCleanupArtifact(artifact);
    throw error;
  }
}

export async function runSetupCommand(spec: SetupCommandSpec, run: Exec = exec): Promise<ExecResult> {
  assertSafeSetupCommand(spec);
  const secrets = new SecretRegistry();
  secrets.add(spec.home.hostDir, "setup home path");
  if (spec.hostBin.includes("/") || spec.hostBin.includes("\\")) {
    secrets.add(spec.hostBin, "setup binary path");
  }
  if (spec.input !== undefined) secrets.add(spec.input, "setup stdin credential");
  for (const value of spec.redactions ?? []) {
    secrets.addStructured(value);
    if (isSafeRawSecret(value)) secrets.add(value, "setup redaction value");
    registerUrlSecrets(secrets, value, "setup URL credential");
  }
  for (const { key, value } of setupSecretEnvEntries(spec.secretEnv ?? {})) {
    secrets.add(value, `environment variable ${key}`);
  }
  const registerCredentials = async (): Promise<void> => {
    try {
      for (const path of spec.credentialFiles ?? []) await registerCredentialFile(secrets, path);
    } catch {
      throw new Error("setup credential file could not be inspected safely");
    }
  };
  await registerCredentials();
  if (!spec.image) {
    const result = await run(spec.hostBin, spec.args, {
      env: {
        ...selectedProcessEnv(PROCESS_ENV),
        HOME: spec.home.hostDir,
        ...(spec.secretEnv ?? {}),
        ...spec.env,
      },
      inheritEnv: false,
      ...(spec.input === undefined ? {} : { input: spec.input }),
      timeoutMs: spec.timeoutMs,
    });
    await registerCredentials();
    return secrets.redactValue(result);
  }

  const envFile = await secretEnvFile(spec.secretEnv ?? {});
  if (envFile) secrets.add(envFile.path);
  const name = spec.containerName ?? `metabench-setup-${randomBytes(6).toString("hex")}`;
  journalCleanupArtifact({ kind: "container", ref: name, action: "remove" });
  try {
    const result = await run("docker", buildSetupDockerArgs(spec, name, envFile?.path), {
      env: selectedProcessEnv(DOCKER_ENV),
      inheritEnv: false,
      ...(spec.input === undefined ? {} : { input: spec.input }),
      timeoutMs: spec.timeoutMs,
    });
    await registerCredentials();
    return secrets.redactValue(result);
  } finally {
    try {
      await removeDockerContainer(name, (command, args, opts) => run(command, args, {
        ...opts,
        env: selectedProcessEnv(DOCKER_ENV),
        inheritEnv: false,
      }));
    } finally {
      await envFile?.cleanup();
    }
  }
}

function registerUrlSecrets(secrets: SecretRegistry, value: string, source: string): void {
  secrets.addMany(credentialBearingUrlValues(value), source);
}

// Local marketplaces cannot be mounted separately: copy them into the owned
// setup home, then point the container CLI at that in-home path.
export async function stageLocalMarketplaces(
  sources: readonly string[],
  home: { hostDir: string; containerDir: string },
): Promise<string[]> {
  const staged: string[] = [];
  for (let index = 0; index < sources.length; index += 1) {
    const source = sources[index]!;
    try {
      await stat(source);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        staged.push(source);
        continue;
      }
      throw new Error(`local marketplace ${index + 1} could not be inspected`);
    }
    const name = `marketplace-${index + 1}`;
    const host = join(home.hostDir, ".metabench-setup", name);
    try {
      await mkdir(join(home.hostDir, ".metabench-setup"), { recursive: true });
      await cp(source, host, { recursive: true, force: false, errorOnExist: true });
    } catch {
      throw new Error(`local marketplace ${index + 1} could not be staged`);
    }
    staged.push(join(home.containerDir, ".metabench-setup", name));
  }
  return staged;
}
