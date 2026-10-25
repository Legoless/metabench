import { constants, createWriteStream } from "node:fs";
import { lstat, mkdir, open, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import {
  REDACTED,
  createSecretRedactingTransform,
  registerCredentialFile,
  type SecretRegistry,
} from "./secrets.js";

const O_NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const DEFAULT_MAX_DEPTH = 16;
const DEFAULT_MAX_FILES = 4096;
const DEFAULT_MAX_FILE_BYTES = 128 * 1024 * 1024;

const DEFAULT_EXCLUDED_NAMES = new Set([
  "auth.json",
  ".credentials.json",
  "credentials.json",
  "antigravity-oauth-token",
  "agy.log",
  ".claude.json",
  "config.toml",
  ".msp-view-v1",
]);

const EXCLUDED_EXTENSIONS = new Set([
  ".db",
  ".db-wal",
  ".db-shm",
  ".sqlite",
  ".sqlite3",
  ".lock",
  ".sock",
]);

const STREAMABLE_TEXT_EXTENSIONS = new Set([
  ".jsonl",
  ".ndjson",
  ".json",
  ".log",
  ".txt",
  ".md",
  ".yaml",
  ".yml",
  ".toml",
  ".xml",
  ".csv",
  ".py",
  ".sh",
  ".js",
  ".ts",
  ".tsx",
  ".jsx",
  ".html",
  ".css",
  ".patch",
  ".diff",
  ".ldr",
  ".mpd",
  ".dat",
]);

export interface SessionArchiveSource {
  // Directory to archive from (e.g. `<runHome>/sessions`).
  srcDir: string;
  // Containment ancestor verified via lstat step-by-step so an agent-planted
  // intermediate symlink inside the writable home or workspace is never traversed.
  boundRoot?: string;
  // Optional relative subdirectory under destRoot (e.g. "brain", "projects").
  destSubdir?: string;
  excludeNames?: ReadonlySet<string>;
}

export interface ArchiveHarnessSessionsOptions {
  sources: readonly SessionArchiveSource[];
  destRoot: string;
  secrets: SecretRegistry;
  // Optional credential file inside runHome whose latest refreshed contents
  // must be registered in `secrets` before redacting any session file.
  credentialFile?: string;
  maxDepth?: number;
  maxFiles?: number;
  maxFileBytes?: number;
}

// Archives redacted harness session journals, subagent transcripts, and tool
// output sidecars into `destRoot` before an isolated run home is deleted.
// Never follows symlinks, skips credential/SQLite artifacts, and creates no
// directory on disk when zero files are archived.
export async function archiveHarnessSessions(
  options: ArchiveHarnessSessionsOptions,
): Promise<string | undefined> {
  if (options.credentialFile) {
    try {
      await registerCredentialFile(options.secrets, options.credentialFile);
    } catch {
      // runHome.cleanup() performs authoritative credential-file validation.
    }
  }

  const maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH;
  const maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES;
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const destRoot = resolve(options.destRoot);
  let archivedFiles = 0;

  const walk = async (
    srcDir: string,
    destDir: string,
    excludeNames: ReadonlySet<string>,
    depth: number,
  ): Promise<void> => {
    if (depth > maxDepth || archivedFiles >= maxFiles) return;
    let entries;
    try {
      entries = await readdir(srcDir, { withFileTypes: true });
    } catch {
      return;
    }
    const usedNames = new Set<string>();
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (archivedFiles >= maxFiles) break;
      if (DEFAULT_EXCLUDED_NAMES.has(entry.name) || excludeNames.has(entry.name)) continue;

      const srcPath = join(srcDir, entry.name);
      let info;
      try {
        info = await lstat(srcPath);
      } catch {
        continue;
      }
      if (info.isSymbolicLink()) continue;

      if (info.isDirectory()) {
        const safeDirName = safeSegmentName(entry.name, options.secrets, usedNames);
        await walk(srcPath, join(destDir, safeDirName), excludeNames, depth + 1);
        continue;
      }

      if (!info.isFile()) continue;
      const ext = extname(entry.name).toLowerCase();
      if (EXCLUDED_EXTENSIONS.has(ext)) continue;
      if (info.size > maxFileBytes) continue;

      const safeFileName = safeSegmentName(entry.name, options.secrets, usedNames);
      const destPath = join(destDir, safeFileName);
      if (await copyRedactedRegularFile(srcPath, destPath, options.secrets, maxFileBytes)) {
        archivedFiles += 1;
      }
    }
  };

  for (const source of options.sources) {
    if (archivedFiles >= maxFiles) break;
    const boundRoot = source.boundRoot ? resolve(source.boundRoot) : resolve(source.srcDir);
    const srcDir = resolve(source.srcDir);
    if (!(await verifyNonSymlinkAncestors(boundRoot, srcDir))) continue;

    const targetDir = source.destSubdir
      ? resolveSafeSubdir(destRoot, source.destSubdir, options.secrets)
      : destRoot;
    if (!targetDir) continue;
    await walk(srcDir, targetDir, source.excludeNames ?? new Set(), 0);
  }

  return archivedFiles > 0 ? destRoot : undefined;
}

async function verifyNonSymlinkAncestors(boundRoot: string, targetDir: string): Promise<boolean> {
  if (targetDir !== boundRoot && !targetDir.startsWith(`${boundRoot}${sep}`)) return false;
  try {
    const rootInfo = await lstat(boundRoot);
    if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) return false;
  } catch {
    return false;
  }
  const rel = relative(boundRoot, targetDir);
  if (!rel) return true;
  let current = boundRoot;
  for (const part of rel.split(sep).filter(Boolean)) {
    current = join(current, part);
    try {
      const info = await lstat(current);
      if (!info.isDirectory() || info.isSymbolicLink()) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function resolveSafeSubdir(destRoot: string, subdir: string, secrets: SecretRegistry): string | undefined {
  const parts = subdir.split(/[\\/]+/).filter(Boolean);
  let current = destRoot;
  for (const part of parts) {
    if (part === "." || part === "..") return undefined;
    const redacted = sanitizeSegment(secrets.redactRaw(part));
    current = join(current, redacted);
  }
  const resolved = resolve(current);
  if (resolved !== destRoot && !resolved.startsWith(`${destRoot}${sep}`)) return undefined;
  return resolved;
}

function safeSegmentName(rawName: string, secrets: SecretRegistry, usedNames: Set<string>): string {
  let name = sanitizeSegment(secrets.redactRaw(rawName));
  if (usedNames.has(name)) {
    const base = name;
    for (let suffix = 1; usedNames.has(name); suffix += 1) {
      name = `${base}-${suffix}`;
    }
  }
  usedNames.add(name);
  return name;
}

function sanitizeSegment(value: string): string {
  const cleaned = value.replace(/[\\/\0]/g, "_");
  if (!cleaned || cleaned === "." || cleaned === "..") return REDACTED;
  return cleaned;
}

async function copyRedactedRegularFile(
  srcPath: string,
  destPath: string,
  secrets: SecretRegistry,
  maxFileBytes: number,
): Promise<boolean> {
  let streamManaged = false;
  let fh;
  try {
    fh = await open(srcPath, constants.O_RDONLY | O_NOFOLLOW);
  } catch {
    return false;
  }
  try {
    const info = await fh.stat();
    if (!info.isFile() || info.size > maxFileBytes) return false;
    await mkdir(dirname(destPath), { recursive: true, mode: 0o700 });
    const ext = extname(srcPath).toLowerCase();
    if (STREAMABLE_TEXT_EXTENSIONS.has(ext)) {
      streamManaged = true;
      await pipeline(
        fh.createReadStream({ autoClose: true }),
        createSecretRedactingTransform(secrets),
        createWriteStream(destPath, { mode: 0o600 }),
      );
      return true;
    }
    const raw = await fh.readFile();
    await writeFile(destPath, secrets.redactBuffer(raw), { mode: 0o600 });
    return true;
  } catch {
    await rm(destPath, { force: true }).catch(() => undefined);
    return false;
  } finally {
    if (!streamManaged) {
      await fh.close().catch(() => undefined);
    }
  }
}
