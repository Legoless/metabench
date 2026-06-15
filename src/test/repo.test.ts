import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exec } from "../util/exec.js";
import { isRemoteUrl, materializeRepo } from "../runner/repo.js";

// Isolated git identity/config so the test never reads the host's ~/.gitconfig
// (signing, default branch, user identity) and never requires one.
const GIT_ENV: Record<string, string> = {
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
};

async function git(args: string[], cwd: string): Promise<string> {
  const res = await exec("git", args, { cwd, env: GIT_ENV, timeoutMs: 60_000 });
  if (res.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr || res.stdout}`);
  return res.stdout.trim();
}

async function exists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

// A source repo with two commits: c1 adds a.txt, c2 adds b.txt.
async function makeSourceRepo(): Promise<{ dir: string; c1: string; c2: string }> {
  const dir = await mkdtemp(join(tmpdir(), "metabench-srcrepo-"));
  await git(["-c", "init.defaultBranch=main", "init", "--quiet"], dir);
  await writeFile(join(dir, "a.txt"), "alpha\n", "utf8");
  await git(["add", "--all"], dir);
  await git(["commit", "--quiet", "-m", "first"], dir);
  const c1 = await git(["rev-parse", "HEAD"], dir);
  await writeFile(join(dir, "b.txt"), "beta\n", "utf8");
  await git(["add", "--all"], dir);
  await git(["commit", "--quiet", "-m", "second"], dir);
  const c2 = await git(["rev-parse", "HEAD"], dir);
  return { dir, c1, c2 };
}

async function freshDest(): Promise<string> {
  // git clone wants a non-existent (or empty) destination.
  const parent = await mkdtemp(join(tmpdir(), "metabench-dest-"));
  return join(parent, "work");
}

test("isRemoteUrl distinguishes URLs and scp-like refs from local paths", () => {
  assert.equal(isRemoteUrl("https://github.com/acme/widget.git"), true);
  assert.equal(isRemoteUrl("git://example.com/x.git"), true);
  assert.equal(isRemoteUrl("ssh://git@example.com/x.git"), true);
  assert.equal(isRemoteUrl("git@github.com:acme/widget.git"), true);
  assert.equal(isRemoteUrl("/opt/mirrors/widget.git"), false);
  assert.equal(isRemoteUrl("./vendor/widget"), false);
  assert.equal(isRemoteUrl("vendor/widget"), false);
});

test("history=strip materializes HEAD and removes .git entirely", async () => {
  const src = await makeSourceRepo();
  const destDir = await freshDest();
  try {
    const repo = await materializeRepo({
      source: src.dir,
      history: "strip",
      destDir,
      benchmarkDir: tmpdir(),
    });
    assert.equal(await exists(join(destDir, "a.txt")), true);
    assert.equal(await exists(join(destDir, "b.txt")), true);
    assert.equal(await exists(join(destDir, ".git")), false, "strip must remove .git");
    assert.equal(repo.resolvedCommit, src.c2, "must capture HEAD commit");
    assert.equal(repo.remote, false, "local source must not be flagged remote");
    assert.equal(repo.history, "strip");
  } finally {
    await rm(src.dir, { recursive: true, force: true });
    await rm(destDir, { recursive: true, force: true });
  }
});

test("ref pins an older commit so later files are absent", async () => {
  const src = await makeSourceRepo();
  const destDir = await freshDest();
  try {
    const repo = await materializeRepo({
      source: src.dir,
      ref: src.c1,
      history: "strip",
      destDir,
      benchmarkDir: tmpdir(),
    });
    assert.equal(repo.resolvedCommit, src.c1, "must resolve to the pinned commit");
    assert.equal(await exists(join(destDir, "a.txt")), true);
    assert.equal(await exists(join(destDir, "b.txt")), false, "b.txt was added after the pinned commit");
  } finally {
    await rm(src.dir, { recursive: true, force: true });
    await rm(destDir, { recursive: true, force: true });
  }
});

test("history=squash leaves a single-commit repo with no prior history", async () => {
  const src = await makeSourceRepo();
  const destDir = await freshDest();
  try {
    const repo = await materializeRepo({
      source: src.dir,
      history: "squash",
      destDir,
      benchmarkDir: tmpdir(),
    });
    assert.equal(repo.resolvedCommit, src.c2, "provenance is captured before history is erased");
    assert.equal(await exists(join(destDir, ".git")), true, "squash keeps a usable .git");
    assert.equal(await exists(join(destDir, "a.txt")), true);
    assert.equal(await exists(join(destDir, "b.txt")), true);
    const count = await git(["rev-list", "--count", "HEAD"], destDir);
    assert.equal(count, "1", "squash must collapse to exactly one commit");
    const remotes = await git(["remote"], destDir);
    assert.equal(remotes, "", "squash must drop the origin remote");
  } finally {
    await rm(src.dir, { recursive: true, force: true });
    await rm(destDir, { recursive: true, force: true });
  }
});

test("history=keep preserves full history", async () => {
  const src = await makeSourceRepo();
  const destDir = await freshDest();
  try {
    const repo = await materializeRepo({
      source: src.dir,
      history: "keep",
      destDir,
      benchmarkDir: tmpdir(),
    });
    assert.equal(repo.history, "keep");
    assert.equal(await exists(join(destDir, ".git")), true);
    const count = await git(["rev-list", "--count", "HEAD"], destDir);
    assert.equal(count, "2", "keep must retain every commit");
  } finally {
    await rm(src.dir, { recursive: true, force: true });
    await rm(destDir, { recursive: true, force: true });
  }
});

test("a relative local source resolves against the benchmark dir", async () => {
  const src = await makeSourceRepo();
  const destDir = await freshDest();
  try {
    // Pass the basename as the source and the parent as benchmarkDir.
    const parent = src.dir.slice(0, src.dir.lastIndexOf("/"));
    const base = src.dir.slice(src.dir.lastIndexOf("/") + 1);
    const repo = await materializeRepo({
      source: base,
      history: "strip",
      destDir,
      benchmarkDir: parent,
    });
    assert.equal(repo.resolvedSource, src.dir, "relative source must resolve against benchmarkDir");
    assert.equal(await exists(join(destDir, "a.txt")), true);
  } finally {
    await rm(src.dir, { recursive: true, force: true });
    await rm(destDir, { recursive: true, force: true });
  }
});
