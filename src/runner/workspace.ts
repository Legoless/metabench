import { createHash } from "node:crypto";
import { cp, mkdir, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";

export interface ProvisionedWorkspace {
  workDir: string;
  runDir: string;
  cleanup: () => Promise<void>;
}

export async function provisionWorkspace(
  templateDir: string,
  runId: string,
): Promise<ProvisionedWorkspace> {
  const runDir = join(tmpdir(), `metabench-${runId}`);
  const workDir = join(runDir, "work");
  await mkdir(workDir, { recursive: true });
  await cp(resolve(templateDir), workDir, {
    recursive: true,
    filter: (src) => {
      const base = src.split("/").pop() ?? "";
      if (base === ".build" || base === ".swiftpm" || base === ".git" || base === "node_modules") {
        return false;
      }
      return true;
    },
  });
  return {
    workDir,
    runDir,
    cleanup: async () => {
      await rm(runDir, { recursive: true, force: true });
    },
  };
}

export interface FileHash {
  path: string;
  sha256: string;
  size: number;
}

export async function snapshotDirectory(dir: string): Promise<Map<string, FileHash>> {
  const out = new Map<string, FileHash>();
  await walk(dir, dir, out);
  return out;
}

export interface WorkspaceDiff {
  added: string[];
  modified: string[];
  removed: string[];
}

export async function diffWorkspace(
  dir: string,
  before: Map<string, FileHash>,
): Promise<WorkspaceDiff> {
  const after = await snapshotDirectory(dir);
  const added: string[] = [];
  const modified: string[] = [];
  const removed: string[] = [];
  for (const [path, hash] of after) {
    const prior = before.get(path);
    if (!prior) added.push(path);
    else if (prior.sha256 !== hash.sha256) modified.push(path);
  }
  for (const path of before.keys()) {
    if (!after.has(path)) removed.push(path);
  }
  return { added: added.sort(), modified: modified.sort(), removed: removed.sort() };
}

async function walk(root: string, dir: string, out: Map<string, FileHash>): Promise<void> {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === ".git" || entry.name === "node_modules" || entry.name === ".build") continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      await walk(root, full, out);
    } else if (entry.isFile()) {
      const rel = relative(root, full);
      const buf = await readFile(full);
      const sha256 = createHash("sha256").update(buf).digest("hex");
      const s = await stat(full);
      out.set(rel, { path: rel, sha256, size: s.size });
    }
  }
}
