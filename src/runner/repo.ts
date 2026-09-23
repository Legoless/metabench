import { chmod, lstat, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { exec } from "../util/exec.js";

// History-erasure policy applied after the repo is checked out. Mirrors the
// manifest's workspace.history enum.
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
  source: string; // as configured, with remote credentials removed
  resolvedSource: string; // absolute local path or credential-free remote URL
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

// Workspace URLs may carry one-shot clone credentials in passwords, query
// parameters, or fragments. They are never safe provenance: keep the raw URL
// only for git's transport, and use this form everywhere else (including a
// retained origin). SSH usernames remain because `git@host` is operational,
// non-secret routing information.
export function sanitizeGitSource(source: string): string {
  if (!isRemoteUrl(source)) return source;
  const suffixStart = gitUrlSuffixStart(source);
  const withoutSuffix = suffixStart < 0 ? source : source.slice(0, suffixStart);
  const schemeEnd = withoutSuffix.indexOf("://");
  if (schemeEnd >= 0) {
    const authorityStart = schemeEnd + 3;
    const pathStart = withoutSuffix.slice(authorityStart).search(/\//);
    const authorityEnd = pathStart < 0 ? withoutSuffix.length : authorityStart + pathStart;
    const at = withoutSuffix.lastIndexOf("@", authorityEnd);
    if (at < authorityStart) return withoutSuffix;
    const scheme = withoutSuffix.slice(0, schemeEnd).toLowerCase();
    const username = withoutSuffix.slice(authorityStart, at).split(":", 1)[0];
    const keepUsername = /^(?:ssh|git\+ssh|ssh\+git)$/.test(scheme) && username;
    return withoutSuffix.slice(0, authorityStart) +
      (keepUsername ? `${username}@` : "") +
      withoutSuffix.slice(at + 1);
  }
  return withoutSuffix.replace(/^([^:@\s]+)(?::[^@\s]*)?@(?=[^/:\s]+:)/, "$1@");
}

function gitUrlSuffixStart(source: string): number {
  const query = source.indexOf("?");
  const fragment = source.indexOf("#");
  if (query < 0) return fragment;
  if (fragment < 0) return query;
  return Math.min(query, fragment);
}

function sanitizeGitText(text: string, rawSource?: string, safeSource?: string): string {
  let exact = rawSource && safeSource && rawSource !== safeSource
    ? text.split(rawSource).join(safeSource)
    : text;
  const suffixStart = rawSource ? gitUrlSuffixStart(rawSource) : -1;
  if (rawSource && suffixStart >= 0) {
    exact = exact.split(rawSource.slice(suffixStart)).join("");
  }
  return exact
    .replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, (source) => sanitizeGitSource(source))
    .replace(/[^/@\s]+@[^/:\s]+:\S+/g, (source) => sanitizeGitSource(source));
}

async function sanitizeGitMetadataFile(path: string, rawSource: string, safeSource: string): Promise<void> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  const sanitized = sanitizeGitText(text, rawSource, safeSource);
  if (sanitized !== text) await writeFile(path, sanitized, "utf8");
}

async function sanitizeGitLogTree(dir: string, rawSource: string, safeSource: string): Promise<void> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  await Promise.all(entries.map((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory()
      ? sanitizeGitLogTree(path, rawSource, safeSource)
      : sanitizeGitMetadataFile(path, rawSource, safeSource);
  }));
}

async function sanitizeRetainedGitMetadata(repoDir: string, rawSource: string, safeSource: string): Promise<void> {
  const gitDir = join(repoDir, ".git");
  await Promise.all([
    sanitizeGitMetadataFile(join(gitDir, "config"), rawSource, safeSource),
    sanitizeGitMetadataFile(join(gitDir, "FETCH_HEAD"), rawSource, safeSource),
    sanitizeGitLogTree(join(gitDir, "logs"), rawSource, safeSource),
  ]);
}

async function repairOwnerAccess(path: string): Promise<void> {
  let info;
  try {
    info = await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (info.isSymbolicLink()) return;
  await chmod(path, info.mode | (info.isDirectory() ? 0o700 : 0o600));
  if (!info.isDirectory()) return;
  const entries = await readdir(path);
  await Promise.all(entries.map((entry) => repairOwnerAccess(join(path, entry))));
}

async function cleanupFailedMaterialization(
  repoDir: string,
  rawSource: string,
  safeSource: string,
): Promise<void> {
  let sanitized = false;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      await repairOwnerAccess(repoDir);
    } catch {
      // Removal may still succeed; retry the full repair/sanitize/remove sequence.
    }
    try {
      await sanitizeRetainedGitMetadata(repoDir, rawSource, safeSource);
      sanitized = true;
    } catch {
      // Removal is the safe fallback when the partial metadata cannot be scrubbed.
    }
    try {
      await rm(repoDir, { recursive: true, force: true });
      return;
    } catch {
      // Transient permissions/filesystem errors get two more owned retries.
    }
  }
  const errors = [new Error("partial git workspace removal failed after 3 attempts")];
  if (!sanitized) errors.unshift(new Error("partial git workspace credential sanitization failed"));
  throw new AggregateError(errors, "partial git workspace cleanup did not complete safely");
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
      "git is required to materialize a git workspace, but `git --version` failed " +
        `(exit ${res.exitCode}): ${(res.stderr || res.stdout).trim()}`,
    );
  }
  gitChecked = true;
}

async function git(
  args: string[],
  opts: {
    cwd?: string;
    env?: Record<string, string>;
    rawSource?: string;
    safeSource?: string;
  } = {},
): Promise<string> {
  const res = await exec("git", args, {
    cwd: opts.cwd,
    // exec runs git in its own session with no controlling terminal, so a
    // private source must fail fast rather than try to prompt on /dev/tty.
    // Credential helpers and askpass still apply.
    env: { GIT_TERMINAL_PROMPT: "0", ...opts.env },
    timeoutMs: GIT_TIMEOUT_MS,
  });
  if (res.exitCode !== 0) {
    const detail = sanitizeGitText((res.stderr || res.stdout).trim(), opts.rawSource, opts.safeSource);
    const command = sanitizeGitText(args.join(" "), opts.rawSource, opts.safeSource);
    throw new Error(`git ${command} failed (exit ${res.exitCode}): ${detail}`);
  }
  return res.stdout;
}

// Clone the configured repo into destDir, materialize `ref`, then erase history
// per policy. Runs entirely on the host before the agent runs; the resulting
// working tree (with .git removed/re-initialized) is what later gets copied into
// each repeat's workspace and then into the runtime images.
export async function materializeRepo(opts: MaterializeRepoOptions): Promise<MaterializedRepo> {
  await ensureGitAvailable();
  const { resolvedSource: cloneSource, remote } = resolveSource(opts.source, opts.benchmarkDir);
  const source = remote ? sanitizeGitSource(opts.source) : opts.source;
  const resolvedSource = remote ? sanitizeGitSource(cloneSource) : cloneSource;
  const sourceSanitizer = remote && cloneSource !== resolvedSource
    ? { rawSource: cloneSource, safeSource: resolvedSource }
    : {};
  const runGit = (
    args: string[],
    callOpts: { cwd?: string; env?: Record<string, string> } = {},
  ): Promise<string> => git(args, { ...callOpts, ...sourceSanitizer });

  try {
    // Full clone (no --depth): any commit reachable from a branch or tag — which a
    // pinned `ref` almost always is — can then be checked out. --no-checkout keeps
    // the working tree empty until we detach onto the requested ref.
    await runGit(["clone", "--quiet", "--no-checkout", cloneSource, opts.destDir]);

    // Materialize the requested ref (detached so it works for a branch, tag, or
    // bare commit alike); otherwise check out the clone's default HEAD.
    if (opts.ref) {
      try {
        // --end-of-options: a ref such as `--upload-pack=...` must never parse as
        // an option (that would run a command on the host, outside Docker).
        await runGit(["checkout", "--quiet", "--detach", "--end-of-options", opts.ref], { cwd: opts.destDir });
      } catch {
        // The ref may not be among the cloned branch tips (e.g. a server-side-only
        // ref). Fetch it explicitly and retry against FETCH_HEAD.
        await runGit(["fetch", "--quiet", "--end-of-options", "origin", opts.ref], { cwd: opts.destDir });
        await runGit(["checkout", "--quiet", "--detach", "FETCH_HEAD"], { cwd: opts.destDir });
      }
    } else {
      await runGit(["checkout", "--quiet", "--detach", "HEAD"], { cwd: opts.destDir });
    }

    // Capture provenance BEFORE erasing history — once .git is gone this is
    // unrecoverable, and the resolved commit is the only durable record of what the
    // agent actually received.
    const resolvedCommit = (await runGit(["rev-parse", "HEAD"], { cwd: opts.destDir })).trim();

    // `git clone` persists its transport URL as origin. Remove credentials before
    // a history=keep workspace is exposed to the agent.
    if (remote) {
      await runGit(["remote", "set-url", "origin", resolvedSource], { cwd: opts.destDir });
      if (opts.history === "keep") {
        await sanitizeRetainedGitMetadata(opts.destDir, cloneSource, resolvedSource);
      }
    }

    if (opts.history === "strip") {
      // No git at all: the agent gets a plain directory of files.
      await rm(join(opts.destDir, ".git"), { recursive: true, force: true });
    } else if (opts.history === "squash") {
      // Drop all history, then re-init a fresh single-commit repo with no remotes.
      await rm(join(opts.destDir, ".git"), { recursive: true, force: true });
      const env = GIT_IDENTITY_ENV;
      // No hooks or templates from the user's git config: they would run here
      // (or be copied into the agent's .git) during the re-init.
      await runGit(["-c", "init.defaultBranch=main", "-c", "core.hooksPath=/dev/null", "init", "--quiet", "--template="], {
        cwd: opts.destDir,
        env,
      });
      await runGit(["add", "--all"], { cwd: opts.destDir, env });
      const label = `metabench: initial state (${source}${opts.ref ? `@${opts.ref}` : ""})`;
      await runGit([
        "-c", "commit.gpgsign=false",
        "-c", "core.hooksPath=/dev/null",
        "commit", "--quiet", "--no-verify", "--allow-empty", "-m", label,
      ], {
        cwd: opts.destDir,
        env,
      });
    }
    // "keep": leave .git (and its remote) intact — the caller warns about this.

    return {
      dir: opts.destDir,
      source,
      resolvedSource,
      ...(opts.ref ? { ref: opts.ref } : {}),
      resolvedCommit,
      history: opts.history,
      remote,
    };
  } catch (error) {
    const message = sanitizeGitText(error instanceof Error ? error.message : String(error), cloneSource, resolvedSource);
    try {
      await cleanupFailedMaterialization(opts.destDir, cloneSource, resolvedSource);
    } catch (cleanupError) {
      throw new AggregateError(
        [
          new Error(message),
          cleanupError,
        ],
        "git workspace materialization and cleanup failed",
      );
    }
    throw new Error(message);
  }
}
