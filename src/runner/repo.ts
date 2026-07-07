import { rm } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { exec } from "../util/exec.js";

// History-erasure policy applied after the repo is checked out. Mirrors the
// manifest's workspace_repo.history enum.
export type HistoryPolicy = "strip" | "squash" | "keep";

export interface MaterializeRepoOptions {
  source: string; // git URL or local path (as configured)
  ref?: string; // branch / tag / commit to check out (default: source HEAD)
  history: HistoryPolicy;
  destDir: string; // empty (or non-existent) dir to clone into
  benchmarkDir: string; // base for resolving a relative local source
}

export interface MaterializedRepo {
  dir: string; // == destDir, the materialized working tree
  source: string; // as configured
  resolvedSource: string; // absolute local path or URL actually cloned
  ref?: string; // as configured
  resolvedCommit: string; // 40-hex HEAD captured BEFORE history was erased
  history: HistoryPolicy;
  remote: boolean; // true when source is a URL (not a local path)
}

// Clones can be large; allow ten minutes before the operation is treated as a
// hang. This is a host-side provisioning step, not a graded stage, so it is not
// bound by the per-stage timeouts in stage.ts.
const GIT_TIMEOUT_MS = 600_000;

// A deterministic, repo-history-free committer identity for the squash re-init.
// Passed via env so `git commit` never reads (or requires) the host user config.
const GIT_IDENTITY_ENV: Record<string, string> = {
  GIT_AUTHOR_NAME: "metabench",
  GIT_AUTHOR_EMAIL: "metabench@localhost",
  GIT_COMMITTER_NAME: "metabench",
  GIT_COMMITTER_EMAIL: "metabench@localhost",
};

// A source is remote when it looks like a URL (scheme://...) or scp-like
// (user@host:path). Everything else is treated as a local filesystem path.
export function isRemoteUrl(source: string): boolean {
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(source) || /^[^/@\s]+@[^/:\s]+:/.test(source);
}

function resolveSource(
  source: string,
  benchmarkDir: string,
): { resolvedSource: string; remote: boolean } {
  if (isRemoteUrl(source)) return { resolvedSource: source, remote: true };
  const resolvedSource = isAbsolute(source) ? source : resolve(benchmarkDir, source);
  return { resolvedSource, remote: false };
}

let gitChecked = false;

// Verify a usable `git` is on PATH before any clone is attempted, so a missing
// toolchain fails with a clear message instead of an opaque spawn error.
export async function ensureGitAvailable(): Promise<void> {
  if (gitChecked) return;
  const res = await exec("git", ["--version"], { timeoutMs: 15_000 });
  if (res.exitCode !== 0) {
    throw new Error(
      "git is required to materialize a workspace_repo, but `git --version` failed " +
        `(exit ${res.exitCode}): ${(res.stderr || res.stdout).trim()}`,
    );
  }
  gitChecked = true;
}

async function git(
  args: string[],
  opts: { cwd?: string; env?: Record<string, string> } = {},
): Promise<string> {
  const res = await exec("git", args, {
    cwd: opts.cwd,
    env: opts.env,
    timeoutMs: GIT_TIMEOUT_MS,
  });
  if (res.exitCode !== 0) {
    const detail = (res.stderr || res.stdout).trim();
    throw new Error(`git ${args.join(" ")} failed (exit ${res.exitCode}): ${detail}`);
  }
  return res.stdout;
}

// Clone the configured repo into destDir, materialize `ref`, then erase history
// per policy. Runs entirely on the host before the agent runs; the resulting
// working tree (with .git removed/re-initialized) is what later gets copied into
// each repeat's workspace and then into the runtime images.
export async function materializeRepo(opts: MaterializeRepoOptions): Promise<MaterializedRepo> {
  await ensureGitAvailable();
  const { resolvedSource, remote } = resolveSource(opts.source, opts.benchmarkDir);

  // Full clone (no --depth): any commit reachable from a branch or tag — which a
  // pinned `ref` almost always is — can then be checked out. --no-checkout keeps
  // the working tree empty until we detach onto the requested ref.
  await git(["clone", "--quiet", "--no-checkout", resolvedSource, opts.destDir]);

  // Materialize the requested ref (detached so it works for a branch, tag, or
  // bare commit alike); otherwise check out the clone's default HEAD.
  if (opts.ref) {
    try {
      await git(["checkout", "--quiet", "--detach", opts.ref], { cwd: opts.destDir });
    } catch {
      // The ref may not be among the cloned branch tips (e.g. a server-side-only
      // ref). Fetch it explicitly and retry against FETCH_HEAD.
      await git(["fetch", "--quiet", "origin", opts.ref], { cwd: opts.destDir });
      await git(["checkout", "--quiet", "--detach", "FETCH_HEAD"], { cwd: opts.destDir });
    }
  } else {
    await git(["checkout", "--quiet", "--detach", "HEAD"], { cwd: opts.destDir });
  }

  // Capture provenance BEFORE erasing history — once .git is gone this is
  // unrecoverable, and the resolved commit is the only durable record of what the
  // agent actually received.
  const resolvedCommit = (await git(["rev-parse", "HEAD"], { cwd: opts.destDir })).trim();

  if (opts.history === "strip") {
    // No git at all: the agent gets a plain directory of files.
    await rm(join(opts.destDir, ".git"), { recursive: true, force: true });
  } else if (opts.history === "squash") {
    // Drop all history, then re-init a fresh single-commit repo with no remotes.
    await rm(join(opts.destDir, ".git"), { recursive: true, force: true });
    const env = GIT_IDENTITY_ENV;
    await git(["-c", "init.defaultBranch=main", "init", "--quiet"], { cwd: opts.destDir, env });
    await git(["add", "--all"], { cwd: opts.destDir, env });
    const label = `metabench: initial state (${opts.source}${opts.ref ? `@${opts.ref}` : ""})`;
    await git(["-c", "commit.gpgsign=false", "commit", "--quiet", "--allow-empty", "-m", label], {
      cwd: opts.destDir,
      env,
    });
  }
  // "keep": leave .git (and its remote) intact — the caller warns about this.

  return {
    dir: opts.destDir,
    source: opts.source,
    resolvedSource,
    ...(opts.ref ? { ref: opts.ref } : {}),
    resolvedCommit,
    history: opts.history,
    remote,
  };
}
