import { createHash } from "node:crypto";
import { cp, lstat, mkdir, readdir, readFile, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { shouldIgnore } from "./ignore.js";

export interface ProvisionedWorkspace {
  workDir: string;
  runDir: string;
  cleanup: () => Promise<void>;
}

// Layers that compose the agent's starting workspace. `repoDir` (a materialized
// git checkout) is the BASE; `templateDir` is copied ON TOP, so template files
// override repo files of the same path. At least one must be set.
export interface ProvisionSources {
  repoDir?: string;
  templateDir?: string;
}

export async function provisionWorkspace(
  sources: ProvisionSources,
  runId: string,
): Promise<ProvisionedWorkspace> {
  const runDir = join(tmpdir(), `metabench-${runId}`);
  const workDir = join(runDir, "work");
  await mkdir(workDir, { recursive: true });

  if (sources.repoDir) {
    // Copy the materialized checkout VERBATIM — every tracked file plus the
    // top-level .git as the history policy left it (present for squash/keep,
    // already removed for strip). The build-artifact ignore list is deliberately
    // NOT applied here: a fresh git checkout contains only tracked files (no
    // generated artifacts), so filtering could only ever drop tracked content —
    // giving the agent less than the committed tree and leaving squash/keep with
    // a dirty `git status`. snapshotDirectory/diffWorkspace still ignore .git and
    // build dirs, so the workspace diff is unaffected. The filter still applies
    // to the template overlay below, which is a raw dir that may carry untracked
    // junk.
    await cp(resolve(sources.repoDir), workDir, { recursive: true, verbatimSymlinks: true });
  }

  if (sources.templateDir) {
    // Relative symlinks stay relative (the default rewrites them to absolute
    // host paths that do not exist inside the containers).
    await cp(resolve(sources.templateDir), workDir, {
      recursive: true,
      verbatimSymlinks: true,
      filter: (src) => !shouldIgnore(src.split("/").pop() ?? ""),
    });
  }

  return {
    workDir,
    runDir,
    cleanup: async () => {
      await rm(runDir, { recursive: true, force: true });
    },
  };
}

// Room B's `includeWorkspace` copy of the agent's whole post-run workspace onto
// the grading scaffolding. Relative symlinks stay relative: the default rewrites
// them to absolute host temp paths that break inside the judge container.
export async function copyAgentWorkspace(agentWorkspaceDir: string, gradeWorkDir: string): Promise<void> {
  await cp(agentWorkspaceDir, gradeWorkDir, {
    recursive: true,
    force: true,
    verbatimSymlinks: true,
    filter: (src) => !shouldIgnore(src.split("/").pop() ?? ""),
  });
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

export async function resolveContainedRegularFile(
  root: string,
  rel: string,
): Promise<string | undefined> {
  let candidate: string;
  try {
    candidate = resolveContainedPath(root, rel);
    const info = await lstat(candidate);
    if (!info.isFile() || info.isSymbolicLink()) return undefined;
    const [rootReal, candidateReal] = await Promise.all([realpath(root), realpath(candidate)]);
    return isInside(rootReal, candidateReal) ? candidateReal : undefined;
  } catch {
    return undefined;
  }
}

export async function prepareContainedDestinationFile(root: string, rel: string): Promise<string> {
  const candidate = resolveContainedPath(root, rel);
  const rootReal = await realpath(root);
  const parent = dirname(candidate);
  const ancestorReal = await realpath(await nearestExistingAncestor(parent));
  if (!isInsideOrSame(rootReal, ancestorReal)) {
    throw new Error(`destination path escapes the workspace: ${rel}`);
  }

  await mkdir(parent, { recursive: true });
  const parentReal = await realpath(parent);
  if (!isInsideOrSame(rootReal, parentReal)) {
    throw new Error(`destination path escapes the workspace: ${rel}`);
  }

  try {
    const existing = await lstat(candidate);
    if (existing.isSymbolicLink()) {
      throw new Error(`destination path is a symbolic link: ${rel}`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  return candidate;
}

function resolveContainedPath(root: string, rel: string): string {
  const rootAbs = resolve(root);
  const candidate = resolve(rootAbs, rel);
  if (candidate === rootAbs || !isInside(rootAbs, candidate)) {
    throw new Error(`path escapes the workspace: ${rel}`);
  }
  return candidate;
}

async function nearestExistingAncestor(path: string): Promise<string> {
  let current = path;
  while (true) {
    try {
      await lstat(current);
      return current;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      const parent = dirname(current);
      if (parent === current) throw err;
      current = parent;
    }
  }
}

function isInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel !== "" && !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);
}

function isInsideOrSame(root: string, candidate: string): boolean {
  return root === candidate || isInside(root, candidate);
}

async function walk(root: string, dir: string, out: Map<string, FileHash>): Promise<void> {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (shouldIgnore(entry.name)) continue;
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
