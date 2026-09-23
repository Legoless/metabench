// Post-run Docker cleanup policy, selected with `metabench run --cleanup <mode>`
// (env METABENCH_CLEANUP). "container" (default) removes every per-run container
// and scratch image but keeps the cached benchmark/agent images; "full" also
// removes the images built this process; "none" keeps per-run containers and
// images for debugging. Runaway containers from timeouts are still stopped and
// live infrastructure (the egress gateway) is always torn down — leaving those
// running is a leak, not a debugging aid.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

export type CleanupMode = "none" | "container" | "full";
export type CleanupArtifact = {
  kind: "container" | "image" | "network" | "path";
  ref: string;
  action: "keep" | "remove" | "stop";
};

interface CleanupJournal {
  schema: "metabench/cleanup-journal/v1";
  pid: number;
  artifacts: CleanupArtifact[];
}

interface JournalState {
  path: string;
  journal: CleanupJournal;
}

const MODES = new Set<string>(["none", "container", "full"]);
const JOURNAL_SCHEMA = "metabench/cleanup-journal/v1";
const journalStates = new Map<string, JournalState>();

export function cleanupMode(env: NodeJS.ProcessEnv = process.env): CleanupMode {
  const raw = env.METABENCH_CLEANUP?.trim();
  if (!raw) return "container";
  if (MODES.has(raw)) return raw as CleanupMode;
  throw new Error(`invalid cleanup mode "${raw}" (expected none, container, or full)`);
}

// Deep seams (docker run, harness launch, judge grading) call this mid-run,
// after containers exist — it must never throw on a malformed env value or it
// would leak the very artifacts cleanup exists to remove. `metabench run`
// validates the mode strictly up front; everywhere else an invalid value falls
// back to the default policy.
function cleanupModeOrDefault(env: NodeJS.ProcessEnv): CleanupMode {
  try {
    return cleanupMode(env);
  } catch {
    return "container";
  }
}

// cleanup=none persists containers whose recorded config (docker inspect)
// includes the auth env forwarded to the harness — warn once wherever the mode
// is honored (run, harness validate smoke runs, ...), not just in `run`.
let warnedKeepContainers = false;

export function keepContainers(env: NodeJS.ProcessEnv = process.env): boolean {
  const keep = cleanupModeOrDefault(env) === "none";
  if (keep && !warnedKeepContainers) {
    warnedKeepContainers = true;
    process.stderr.write(
      "[metabench] WARNING: cleanup=none keeps per-run containers; a kept agent " +
        "container's recorded config includes any auth env forwarded to the harness " +
        "(visible via `docker inspect`). Local debugging only.\n",
    );
  }
  return keep;
}

export function cleanupJournalDirectory(env: NodeJS.ProcessEnv = process.env): string {
  const uid = typeof process.getuid === "function" ? process.getuid() : "user";
  const directory = resolve(
    env.METABENCH_CLEANUP_JOURNAL_DIR?.trim() || join(tmpdir(), `metabench-cleanup-${uid}`),
  );
  if (dirname(directory) !== resolve(tmpdir())) {
    throw new Error("cleanup journal directory must be a direct child of the OS temporary directory");
  }
  return directory;
}

export function journalRunContainer(
  ref: string,
  env: NodeJS.ProcessEnv = process.env,
): CleanupArtifact {
  const artifact: CleanupArtifact = {
    kind: "container",
    ref,
    action: cleanupModeOrDefault(env) === "none" ? "stop" : "remove",
  };
  journalCleanupArtifact(artifact, cleanupJournalDirectory(env));
  return artifact;
}

export function journalScratchImage(
  ref: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (cleanupModeOrDefault(env) === "none") return false;
  journalCleanupArtifact({ kind: "image", ref, action: "remove" }, cleanupJournalDirectory(env));
  return true;
}

export function journalCleanupArtifact(
  artifact: CleanupArtifact,
  directory = cleanupJournalDirectory(),
): void {
  validateArtifact(artifact);
  const state = journalState(directory);
  if (state.journal.artifacts.some((candidate) => sameArtifact(candidate, artifact))) return;
  state.journal.artifacts.push(artifact);
  persistJournal(state.path, state.journal);
}

export function forgetCleanupArtifact(
  artifact: CleanupArtifact,
  directory = cleanupJournalDirectory(),
): void {
  const state = journalStates.get(resolve(directory));
  if (!state) return;
  const index = state.journal.artifacts.findIndex((candidate) => sameArtifact(candidate, artifact));
  if (index < 0) return;
  state.journal.artifacts.splice(index, 1);
  persistJournal(state.path, state.journal);
}

// A forced exit (second SIGINT/SIGTERM) skips every finally block, so the agent
// container would keep spending on the model API until the next run's recovery.
// Synchronously remove (or, under cleanup=none, stop) this process's journaled
// containers first; networks, images, and paths are left to that recovery.
export function removeOwnContainersSync(run: typeof execFileSync = execFileSync): void {
  const refs = (action: CleanupArtifact["action"]): string[] =>
    [...journalStates.values()].flatMap(({ journal }) =>
      journal.artifacts
        .filter((artifact) => artifact.kind === "container" && artifact.action === action)
        .map((artifact) => artifact.ref),
    );
  for (const [verb, names] of [[["rm", "-f"], refs("remove")], [["kill"], refs("stop")]] as const) {
    if (names.length === 0) continue;
    try {
      run("docker", [...verb, ...names], { stdio: "ignore", timeout: 30_000 });
    } catch {
      // Best effort: the journal still lists them for the next `metabench run`.
    }
  }
}

export async function recoverCleanupJournals(
  recover: (artifact: CleanupArtifact) => Promise<void>,
  options: {
    directory?: string;
    isProcessLive?: (pid: number) => boolean;
  } = {},
): Promise<{ recovered: number; deferred: number }> {
  const directory = resolve(options.directory ?? cleanupJournalDirectory());
  const isProcessLive = options.isProcessLive ?? processIsLive;
  let files: string[];
  try {
    assertJournalDirectory(directory, false);
    files = readdirSync(directory)
      .filter((name) => /^\d+-[a-f0-9]+\.json$/.test(name))
      .map((name) => join(directory, name));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { recovered: 0, deferred: 0 };
    throw error;
  }

  const journals: Array<{ path: string; journal: CleanupJournal }> = [];
  const errors: unknown[] = [];
  for (const path of files) {
    try {
      const journal = readJournal(path);
      if (journal) journals.push({ path, journal });
    } catch (error) {
      errors.push(error);
    }
  }

  const liveImageRefs = new Set(
    journals
      .filter(({ journal }) => isProcessLive(journal.pid))
      .flatMap(({ journal }) =>
        journal.artifacts.filter((artifact) => artifact.kind === "image").map((artifact) => artifact.ref),
      ),
  );

  let recovered = 0;
  let deferred = 0;
  for (const entry of journals) {
    if (isProcessLive(entry.journal.pid)) continue;
    for (let index = entry.journal.artifacts.length - 1; index >= 0; index -= 1) {
      const artifact = entry.journal.artifacts[index]!;
      if (artifact.action === "keep") {
        entry.journal.artifacts.splice(index, 1);
        persistJournal(entry.path, entry.journal);
        continue;
      }
      if (artifact.kind === "image" && liveImageRefs.has(artifact.ref)) {
        deferred += 1;
        continue;
      }
      try {
        await recover(artifact);
        entry.journal.artifacts.splice(index, 1);
        persistJournal(entry.path, entry.journal);
        recovered += 1;
      } catch (error) {
        errors.push(
          new Error(`cleanup recovery failed for ${artifact.kind} ${artifact.ref}`, { cause: error }),
        );
      }
    }
  }

  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, "cleanup journal recovery failed");
  return { recovered, deferred };
}

function journalState(directory: string): JournalState {
  const resolved = resolve(directory);
  let state = journalStates.get(resolved);
  if (state) return state;
  state = {
    path: join(resolved, `${process.pid}-${randomBytes(8).toString("hex")}.json`),
    journal: { schema: JOURNAL_SCHEMA, pid: process.pid, artifacts: [] },
  };
  journalStates.set(resolved, state);
  return state;
}

function persistJournal(path: string, journal: CleanupJournal): void {
  if (journal.artifacts.length === 0) {
    rmSync(path, { force: true });
    return;
  }
  const directory = dirname(path);
  assertJournalDirectory(directory, true);
  const temp = `${path}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(temp, `${JSON.stringify(journal)}\n`, { encoding: "utf8", flag: "wx", mode: 0o600 });
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

function readJournal(path: string): CleanupJournal | undefined {
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  if (
    !stat.isFile() ||
    (stat.mode & 0o077) !== 0 ||
    (typeof process.getuid === "function" && stat.uid !== process.getuid())
  ) {
    throw new Error(`unsafe cleanup journal: ${path}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error(`invalid cleanup journal: ${path}`, { cause: error });
  }
  if (!parsed || typeof parsed !== "object") throw new Error(`invalid cleanup journal: ${path}`);
  const value = parsed as Partial<CleanupJournal>;
  if (
    value.schema !== JOURNAL_SCHEMA ||
    !Number.isInteger(value.pid) ||
    (value.pid ?? 0) <= 0 ||
    !Array.isArray(value.artifacts)
  ) {
    throw new Error(`invalid cleanup journal: ${path}`);
  }
  for (const artifact of value.artifacts) validateArtifact(artifact);
  return value as CleanupJournal;
}

function validateArtifact(value: unknown): asserts value is CleanupArtifact {
  if (!value || typeof value !== "object") throw new Error("invalid cleanup journal artifact");
  const artifact = value as Partial<CleanupArtifact>;
  const validKind =
    artifact.kind === "container" ||
    artifact.kind === "image" ||
    artifact.kind === "network" ||
    artifact.kind === "path";
  const validAction =
    artifact.action === "remove" ||
    (artifact.action === "stop" && artifact.kind === "container") ||
    (artifact.action === "keep" && artifact.kind === "image");
  if (!validKind || !validAction || typeof artifact.ref !== "string" || !artifact.ref.trim()) {
    throw new Error("invalid cleanup journal artifact");
  }
  // Reapable paths are only the temp directories Metabench itself creates
  // (proxy material, the 0600 harness/setup env files, isolated harness homes):
  // a direct child of the OS temp dir named with our prefix. A hard kill strands
  // credential-bearing ones, so the reaper must reach them — but never anything
  // nested, relative, or outside that root.
  if (
    artifact.kind === "path" &&
    (dirname(resolve(artifact.ref)) !== resolve(tmpdir()) ||
      !basename(resolve(artifact.ref)).startsWith("metabench-"))
  ) {
    throw new Error("invalid cleanup journal path");
  }
}

function sameArtifact(left: CleanupArtifact, right: CleanupArtifact): boolean {
  return left.kind === right.kind && left.ref === right.ref && left.action === right.action;
}

function processIsLive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function assertJournalDirectory(directory: string, create: boolean): void {
  if (dirname(resolve(directory)) !== resolve(tmpdir())) {
    throw new Error("cleanup journal directory must be a direct child of the OS temporary directory");
  }
  if (create) {
    try {
      mkdirSync(directory, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  const stat = lstatSync(directory);
  if (
    !stat.isDirectory() ||
    (stat.mode & 0o077) !== 0 ||
    (typeof process.getuid === "function" && stat.uid !== process.getuid())
  ) {
    throw new Error(`unsafe cleanup journal directory: ${directory}`);
  }
}

// Every image buildImage tags this process, in build order. --cleanup full
// removes them once the whole run (or matrix) is done — combos share the
// benchmark image, so per-combo removal would break later runs. Composed agent
// images build FROM the benchmark image, so removal walks newest-first to
// delete children before their base.
const trackedImageRefs: string[] = [];

export function trackImageForCleanup(ref: string): void {
  if (!trackedImageRefs.includes(ref)) trackedImageRefs.push(ref);
  const action = cleanupModeOrDefault(process.env) === "full" ? "remove" : "keep";
  journalCleanupArtifact({ kind: "image", ref, action });
}

export async function removeTrackedImages(remove: (ref: string) => Promise<void>): Promise<void> {
  const refs = trackedImageRefs.splice(0).reverse();
  const errors: unknown[] = [];
  for (const ref of refs) {
    try {
      if (imageIsProtectedByAnotherProcess(ref)) continue;
      await remove(ref);
      forgetCleanupArtifact({ kind: "image", ref, action: "remove" });
      forgetCleanupArtifact({ kind: "image", ref, action: "keep" });
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, "tracked image cleanup failed");
}

export function releaseTrackedImages(): void {
  const refs = trackedImageRefs.splice(0);
  for (const ref of refs) {
    forgetCleanupArtifact({ kind: "image", ref, action: "keep" });
  }
}

function imageIsProtectedByAnotherProcess(ref: string): boolean {
  const directory = cleanupJournalDirectory();
  try {
    assertJournalDirectory(directory, false);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  const ownPath = journalStates.get(directory)?.path;
  for (const name of readdirSync(directory)) {
    if (!/^\d+-[a-f0-9]+\.json$/.test(name)) continue;
    const path = join(directory, name);
    if (path === ownPath) continue;
    const journal = readJournal(path);
    if (!journal) continue;
    if (
      processIsLive(journal.pid) &&
      journal.artifacts.some((artifact) => artifact.kind === "image" && artifact.ref === ref)
    ) {
      return true;
    }
  }
  return false;
}
