import { chmod, copyFile, mkdir, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { expandHome, userHome } from "../util/metabench-paths.js";
import { exec } from "../util/exec.js";

export type BuiltInHarnessAuth = "antigravity" | "claude-code" | "codex" | "grok" | "musecode" | "opencode";

export interface AuthFileCandidate {
  source: string;
  destination: string;
}

// On macOS, Claude Code stores its login in the Keychain and writes no
// .credentials.json, so the file-copy path finds nothing. Reading the item back
// out yields the same JSON blob the Linux login writes to disk, which is what
// the isolated harness home wants.
const CLAUDE_KEYCHAIN_SERVICE = "Claude Code-credentials";
// The Keychain asks for approval the first time a binary reads an item. With no
// GUI session that request cannot be answered and `security` blocks forever, so
// the read is bounded — it has no timeout flag of its own.
const KEYCHAIN_TIMEOUT_MS = 10_000;

export interface AuthFileDeps {
  platform?: NodeJS.Platform;
  readKeychain?: () => Promise<string | undefined>;
}

// Returns the raw credential JSON, or undefined when the item is absent or the
// read was denied. Never logs the blob.
export async function readClaudeKeychainCredential(): Promise<string | undefined> {
  // `security` resolves the login keychain without any environment (verified:
  // `env -i security find-generic-password ...` succeeds), so it gets an exact
  // empty env rather than inheriting Metabench's.
  const result = await exec("security", ["find-generic-password", "-s", CLAUDE_KEYCHAIN_SERVICE, "-w"], {
    timeoutMs: KEYCHAIN_TIMEOUT_MS,
    inheritEnv: false,
    env: {},
  });
  if (result.timedOut) {
    throw new Error(
      `[claude-code] macOS Keychain read timed out after ${KEYCHAIN_TIMEOUT_MS}ms. The Keychain ` +
        "prompts for approval on first access and cannot prompt without a desktop session. Run " +
        "Metabench once from a normal terminal and choose Always Allow, or set CLAUDE_CODE_OAUTH_TOKEN.",
    );
  }
  // 44 is errSecItemNotFound (no such login); a denied prompt exits non-zero
  // too. Both mean "no credential here", not a fault worth aborting the run.
  if (result.exitCode !== 0) return undefined;
  const blob = result.stdout.trim();
  if (!blob) return undefined;
  try {
    JSON.parse(blob);
  } catch {
    // Writing a non-JSON blob would surface later as an opaque harness failure.
    throw new Error(
      `[claude-code] the "${CLAUDE_KEYCHAIN_SERVICE}" Keychain item is not valid JSON. Re-run ` +
        "`claude login`, or set CLAUDE_CODE_OAUTH_TOKEN to bypass the Keychain.",
    );
  }
  return blob;
}

function configuredDir(value: string | undefined, fallback: string, env: NodeJS.ProcessEnv): string {
  return resolve(expandHome(value?.trim() || fallback, env));
}

// Only credential artifacts are copied. The surrounding host config stays out of
// the isolated harness home so plugins, settings, and history cannot bleed in.
export function standardAuthFileCandidates(
  harness: BuiltInHarnessAuth,
  env: NodeJS.ProcessEnv = process.env,
): AuthFileCandidate[] {
  const home = userHome(env);
  if (harness === "codex") {
    return [{
      source: join(configuredDir(env.CODEX_HOME, join(home, ".codex"), env), "auth.json"),
      destination: "auth.json",
    }];
  }
  if (harness === "claude-code") {
    const configDir = configuredDir(env.CLAUDE_CONFIG_DIR, join(home, ".claude"), env);
    return [{
      source: join(configDir, ".credentials.json"),
      destination: ".credentials.json",
    }];
  }
  if (harness === "grok") {
    return [{
      source: join(configuredDir(env.GROK_HOME ?? env.METABENCH_GROK_HOME, join(home, ".grok"), env), "auth.json"),
      destination: "auth.json",
    }];
  }
  if (harness === "musecode") {
    // Muse Code keeps auth.json in its XDG config root. The isolated home lays
    // that root out as config/muse so XDG_CONFIG_HOME=<home>/config finds it.
    const configHome = configuredDir(env.XDG_CONFIG_HOME, join(home, ".config"), env);
    return [{
      source: join(configuredDir(env.METABENCH_MUSECODE_HOME, join(configHome, "muse"), env), "auth.json"),
      destination: join("config", "muse", "auth.json"),
    }];
  }
  if (harness === "antigravity") {
    // agy reads only its OAuth token file (rewritten on refresh) from the app
    // data dir; the isolated home is the run's $HOME.
    return [{
      source: join(
        configuredDir(env.METABENCH_ANTIGRAVITY_HOME, join(home, ".gemini", "antigravity-cli"), env),
        "antigravity-oauth-token",
      ),
      destination: join(".gemini", "antigravity-cli", "antigravity-oauth-token"),
    }];
  }
  const dataHome = configuredDir(env.XDG_DATA_HOME, join(home, ".local", "share"), env);
  return [{
    source: join(dataHome, "opencode", "auth.json"),
    destination: join("data", "opencode", "auth.json"),
  }];
}

export async function copyStandardAuthFile(
  harness: BuiltInHarnessAuth,
  isolatedHome: string,
  env: NodeJS.ProcessEnv = process.env,
  deps: AuthFileDeps = {},
): Promise<boolean> {
  for (const candidate of standardAuthFileCandidates(harness, env)) {
    try {
      if (!(await stat(candidate.source)).isFile()) continue;
      const destination = join(isolatedHome, candidate.destination);
      await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
      await copyFile(candidate.source, destination);
      await chmod(destination, 0o600);
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") continue;
      throw error;
    }
  }
  // Fallback for a Keychain-only macOS login, which leaves no file to copy.
  if (harness === "claude-code" && (deps.platform ?? process.platform) === "darwin") {
    const blob = await (deps.readKeychain ?? readClaudeKeychainCredential)();
    if (blob) {
      const destination = join(isolatedHome, ".credentials.json");
      await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
      await writeFile(destination, `${blob}\n`, { encoding: "utf8", mode: 0o600 });
      await chmod(destination, 0o600);
      return true;
    }
  }
  return false;
}
