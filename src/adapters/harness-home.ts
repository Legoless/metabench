import { chmod, copyFile, cp, lstat, mkdir, mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { copyStandardAuthFile, type BuiltInHarnessAuth } from "./auth-files.js";
import { expandHome } from "../util/metabench-paths.js";
import { registerCredentialFile, sanitizeDirectory, type SecretRegistry } from "./secrets.js";
import { forgetCleanupArtifact, journalCleanupArtifact } from "../runner/cleanup.js";

export interface HarnessHomeLease {
  path: string;
  cleanup(): Promise<void>;
}

export interface HarnessHomeSeed extends HarnessHomeLease {
  copiedAuth: boolean;
}

const CREDENTIAL_PATHS: Record<BuiltInHarnessAuth, string> = {
  antigravity: join(".gemini", "antigravity-cli", "antigravity-oauth-token"),
  "claude-code": ".credentials.json",
  codex: "auth.json",
  grok: "auth.json",
  musecode: join("config", "muse", "auth.json"),
  opencode: join("data", "opencode", "auth.json"),
};

// An operator-managed source home whose layout differs from the isolated home:
// METABENCH_MUSECODE_HOME is a Muse config root holding auth.json directly, and
// METABENCH_ANTIGRAVITY_HOME is the agy app data dir holding its token file.
const SOURCE_CREDENTIAL_PATHS: Partial<Record<BuiltInHarnessAuth, string>> = {
  antigravity: "antigravity-oauth-token",
  musecode: "auth.json",
};

export function credentialFilePath(harness: BuiltInHarnessAuth, home: string): string {
  return join(home, CREDENTIAL_PATHS[harness]);
}

export async function createHarnessHomeSeed(
  harness: BuiltInHarnessAuth | "kimicode",
  options: { sourceHome?: string; env?: NodeJS.ProcessEnv; copyAuth?: boolean } = {},
): Promise<HarnessHomeSeed> {
  const env = options.env ?? process.env;
  const path = await mkdtemp(join(tmpdir(), `metabench-${harness}-seed-`));
  await chmod(path, 0o700);
  // Journaled: the seed holds the copied credential file, so a hard kill must
  // not strand it — the next `metabench run` reaps it.
  journalCleanupArtifact({ kind: "path", ref: path, action: "remove" });
  try {
    let copiedAuth = false;
    if (options.copyAuth !== false) {
      if (harness === "kimicode") {
        throw new Error("kimicode homes are env-authenticated; copyAuth must be false");
      }
      copiedAuth = options.sourceHome
        ? await copyCredentialFromHome(harness, resolve(expandHome(options.sourceHome, env)), path)
        : await copyStandardAuthFile(harness, path, env);
    }
    return {
      path,
      copiedAuth,
      cleanup: () => removeOwnedHome(path),
    };
  } catch (error) {
    await removeOwnedHome(path);
    throw error;
  }
}

async function copyCredentialFromHome(
  harness: BuiltInHarnessAuth,
  sourceHome: string,
  destinationHome: string,
): Promise<boolean> {
  const source = join(sourceHome, SOURCE_CREDENTIAL_PATHS[harness] ?? CREDENTIAL_PATHS[harness]);
  try {
    if (!(await stat(source)).isFile()) return false;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw error;
  }
  const destination = credentialFilePath(harness, destinationHome);
  await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
  await copyFile(source, destination);
  await chmod(destination, 0o600);
  return true;
}

export async function cloneHarnessHome(seedPath: string, label: string): Promise<HarnessHomeLease> {
  const root = await mkdtemp(join(tmpdir(), `metabench-${label}-run-`));
  journalCleanupArtifact({ kind: "path", ref: root, action: "remove" });
  const path = join(root, "home");
  try {
    await cp(seedPath, path, { recursive: true, force: false, errorOnExist: true });
    await chmod(path, 0o700);
    return {
      path,
      cleanup: () => removeOwnedHome(root),
    };
  } catch (error) {
    await removeOwnedHome(root);
    throw error;
  }
}

async function removeOwnedHome(path: string): Promise<void> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      await repairDirectoryModes(path);
      await rm(path, { recursive: true, force: true });
    } catch (error) {
      lastError = error;
    }
    try {
      await stat(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        forgetCleanupArtifact({ kind: "path", ref: path, action: "remove" });
        return;
      }
      lastError = error;
    }
  }
  throw new Error("credential-home cleanup failed after 3 attempts", { cause: lastError });
}

async function repairDirectoryModes(path: string): Promise<void> {
  let info;
  try {
    info = await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (!info.isDirectory() || info.isSymbolicLink()) return;
  await chmod(path, 0o700);
  for (const entry of await readdir(path, { withFileTypes: true })) {
    if (entry.isDirectory() && !entry.isSymbolicLink()) {
      await repairDirectoryModes(join(path, entry.name));
    }
  }
}

export async function cloneCredentialHome(
  seedPath: string,
  label: string,
  harness: BuiltInHarnessAuth,
  secrets: SecretRegistry,
): Promise<HarnessHomeLease> {
  const lease = await cloneHarnessHome(seedPath, label);
  try {
    // The host path is operational metadata, not result provenance. Register it
    // so a CLI that prints its config path cannot persist that path in logs.
    secrets.add(lease.path);
    await registerCredentialFile(secrets, credentialFilePath(harness, lease.path));
    return {
      path: lease.path,
      cleanup: async () => {
        const errors: unknown[] = [];
        try {
          await registerCredentialFile(secrets, credentialFilePath(harness, lease.path));
        } catch {
          errors.push(new Error("refreshed credential file could not be inspected safely"));
        }
        try {
          try {
            await lease.cleanup();
          } catch (initialCleanupError) {
            // If ordinary deletion cannot reap the clone, scrub every known
            // credential from the surviving tree before one final removal attempt.
            // A second failure is still fatal to the run, but no successful scrub
            // is silently discarded as an ordinary process exit.
            try {
              await sanitizeDirectory(dirname(lease.path), secrets);
              await lease.cleanup();
            } catch (fallbackError) {
              throw new AggregateError(
                [initialCleanupError, fallbackError],
                "credential-home cleanup and sanitization fallback failed",
              );
            }
          }
        } catch (error) {
          errors.push(error);
        }
        if (errors.length === 1) throw errors[0];
        if (errors.length > 1) {
          throw new AggregateError(errors, "credential inspection and cleanup both failed");
        }
      },
    };
  } catch (error) {
    await lease.cleanup();
    throw error;
  }
}
