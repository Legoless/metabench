import { chmod, copyFile, mkdir, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { expandHome, userHome } from "../util/metabench-paths.js";

export type BuiltInHarnessAuth = "claude-code" | "codex" | "grok" | "opencode";

export interface AuthFileCandidate {
  source: string;
  destination: string;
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
  return false;
}
