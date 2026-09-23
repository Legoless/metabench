import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readlink, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  copyAgentWorkspace,
  prepareContainedDestinationFile,
  provisionWorkspace,
  resolveContainedRegularFile,
} from "../runner/workspace.js";

async function exists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

async function read(p: string): Promise<string> {
  return readFile(p, "utf8");
}

test("provisionWorkspace keeps relative symlinks relative in the repo base and the template", async () => {
  const base = await mkdtemp(join(tmpdir(), "metabench-prov-links-"));
  const repoDir = join(base, "repo");
  const tplDir = join(base, "tpl");
  await mkdir(join(repoDir, "sub"), { recursive: true });
  await writeFile(join(repoDir, "sub", "a"), "a", "utf8");
  await symlink("sub/a", join(repoDir, "link"));
  await mkdir(join(tplDir, "docs"), { recursive: true });
  await writeFile(join(tplDir, "docs", "r.md"), "r", "utf8");
  await symlink("docs/r.md", join(tplDir, "README"));

  const ws = await provisionWorkspace({ repoDir, templateDir: tplDir }, "prov-links");
  try {
    assert.equal(await readlink(join(ws.workDir, "link")), "sub/a");
    assert.equal(await readlink(join(ws.workDir, "README")), "docs/r.md");
  } finally {
    await ws.cleanup();
    await rm(base, { recursive: true, force: true });
  }
});

test("provisionWorkspace copies the repo base verbatim and overlays the template on top", async () => {
  const base = await mkdtemp(join(tmpdir(), "metabench-prov-"));
  const repoDir = join(base, "repo");
  const tplDir = join(base, "tpl");

  // Repo base: .git, a tracked dir whose basename is in the ignore set, content.
  await mkdir(join(repoDir, ".git"), { recursive: true });
  await writeFile(join(repoDir, ".git", "HEAD"), "ref: refs/heads/main\n", "utf8");
  await mkdir(join(repoDir, ".swiftpm", "xcode"), { recursive: true });
  await writeFile(join(repoDir, ".swiftpm", "xcode", "data"), "tracked", "utf8");
  await writeFile(join(repoDir, "a.txt"), "repo-a", "utf8");
  await writeFile(join(repoDir, "shared.txt"), "repo-shared", "utf8");

  // Template overlay: overrides shared.txt and adds b.txt.
  await mkdir(tplDir, { recursive: true });
  await writeFile(join(tplDir, "shared.txt"), "tpl-shared", "utf8");
  await writeFile(join(tplDir, "b.txt"), "tpl-b", "utf8");

  const ws = await provisionWorkspace({ repoDir, templateDir: tplDir }, "prov-overlay");
  try {
    assert.equal(await read(join(ws.workDir, "a.txt")), "repo-a", "repo file must be present");
    assert.equal(await read(join(ws.workDir, "b.txt")), "tpl-b", "template-only file must be present");
    assert.equal(
      await read(join(ws.workDir, "shared.txt")),
      "tpl-shared",
      "template must override the repo on conflict",
    );
    assert.equal(await exists(join(ws.workDir, ".git", "HEAD")), true, ".git must be preserved");
    assert.equal(
      await exists(join(ws.workDir, ".swiftpm", "xcode", "data")),
      true,
      "a tracked path whose basename is in the ignore set must be copied verbatim from the repo",
    );
  } finally {
    await ws.cleanup();
    await rm(base, { recursive: true, force: true });
  }
});

test("provisionWorkspace copies the entire .git subtree (refs/logs/submodules) without corruption", async () => {
  // Regression: a branch/tag/submodule named like a build-artifact dir (e.g. a
  // branch "target", a submodule "venv") creates .git paths whose basename is in
  // the ignore set. The whole checkout — .git included — must survive, or
  // squash/keep mode hands the agent a corrupted repo.
  const base = await mkdtemp(join(tmpdir(), "metabench-prov-"));
  const repoDir = join(base, "repo");
  await mkdir(join(repoDir, ".git", "refs", "heads"), { recursive: true });
  await mkdir(join(repoDir, ".git", "logs", "refs", "heads"), { recursive: true });
  await mkdir(join(repoDir, ".git", "modules", "venv"), { recursive: true });
  await writeFile(join(repoDir, ".git", "HEAD"), "ref: refs/heads/main\n", "utf8");
  await writeFile(join(repoDir, ".git", "refs", "heads", "target"), "deadbeef\n", "utf8");
  await writeFile(join(repoDir, ".git", "logs", "refs", "heads", "target"), "log\n", "utf8");
  await writeFile(join(repoDir, ".git", "modules", "venv", "config"), "[core]\n", "utf8");
  await writeFile(join(repoDir, "code.txt"), "x", "utf8");

  const ws = await provisionWorkspace({ repoDir }, "prov-git-collision");
  try {
    assert.equal(await exists(join(ws.workDir, ".git", "refs", "heads", "target")), true);
    assert.equal(await exists(join(ws.workDir, ".git", "logs", "refs", "heads", "target")), true);
    assert.equal(await exists(join(ws.workDir, ".git", "modules", "venv", "config")), true);
    assert.equal(await read(join(ws.workDir, "code.txt")), "x");
  } finally {
    await ws.cleanup();
    await rm(base, { recursive: true, force: true });
  }
});

test("provisionWorkspace skips build-artifact dirs in the TEMPLATE overlay", async () => {
  // The ignore filter still applies to the template (a raw dir that may carry
  // untracked junk) even though the repo base is copied verbatim.
  const base = await mkdtemp(join(tmpdir(), "metabench-prov-"));
  const tplDir = join(base, "tpl");
  await mkdir(join(tplDir, "node_modules", "dep"), { recursive: true });
  await writeFile(join(tplDir, "node_modules", "dep", "index.js"), "junk", "utf8");
  await writeFile(join(tplDir, "keep.txt"), "kept", "utf8");

  const ws = await provisionWorkspace({ templateDir: tplDir }, "prov-tpl-ignore");
  try {
    assert.equal(await read(join(ws.workDir, "keep.txt")), "kept");
    assert.equal(
      await exists(join(ws.workDir, "node_modules")),
      false,
      "template build-artifact dirs must be skipped",
    );
  } finally {
    await ws.cleanup();
    await rm(base, { recursive: true, force: true });
  }
});

test("provisionWorkspace with only a templateDir produces no .git", async () => {
  const base = await mkdtemp(join(tmpdir(), "metabench-prov-"));
  const tplDir = join(base, "tpl");
  await mkdir(tplDir, { recursive: true });
  await writeFile(join(tplDir, "main.swift"), "code", "utf8");

  const ws = await provisionWorkspace({ templateDir: tplDir }, "prov-template-only");
  try {
    assert.equal(await read(join(ws.workDir, "main.swift")), "code");
    assert.equal(await exists(join(ws.workDir, ".git")), false);
  } finally {
    await ws.cleanup();
    await rm(base, { recursive: true, force: true });
  }
});

test("resolveContainedRegularFile rejects traversal and symlink escapes", async () => {
  const base = await mkdtemp(join(tmpdir(), "metabench-contained-"));
  const root = join(base, "work");
  const sibling = join(base, "work-other");
  await mkdir(join(root, "nested"), { recursive: true });
  await mkdir(sibling);
  await writeFile(join(root, "nested", "safe.txt"), "safe", "utf8");
  await writeFile(join(sibling, "secret.txt"), "secret", "utf8");
  await symlink(join(sibling, "secret.txt"), join(root, "direct-link"));
  await symlink(sibling, join(root, "parent-link"));

  try {
    assert.equal(
      await resolveContainedRegularFile(root, "nested/safe.txt"),
      await realpath(join(root, "nested", "safe.txt")),
    );
    assert.equal(await resolveContainedRegularFile(root, "../work-other/secret.txt"), undefined);
    assert.equal(await resolveContainedRegularFile(root, "direct-link"), undefined);
    assert.equal(await resolveContainedRegularFile(root, "parent-link/secret.txt"), undefined);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("prepareContainedDestinationFile rejects symlink parents and destinations", async () => {
  const base = await mkdtemp(join(tmpdir(), "metabench-contained-dst-"));
  const root = join(base, "work");
  const outside = join(base, "outside");
  await mkdir(root);
  await mkdir(outside);
  await writeFile(join(outside, "target.txt"), "outside", "utf8");
  await symlink(outside, join(root, "parent-link"));
  await symlink(join(outside, "target.txt"), join(root, "file-link"));

  try {
    assert.equal(
      await prepareContainedDestinationFile(root, "nested/output.txt"),
      join(root, "nested", "output.txt"),
    );
    await assert.rejects(
      () => prepareContainedDestinationFile(root, "parent-link/output.txt"),
      /destination path escapes the workspace/,
    );
    await assert.rejects(
      () => prepareContainedDestinationFile(root, "file-link"),
      /destination path is a symbolic link/,
    );
    assert.equal(await exists(join(outside, "output.txt")), false);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("copyAgentWorkspace keeps relative symlinks relative and skips build artifacts", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-agent-copy-"));
  try {
    const agent = join(root, "agent");
    const grade = join(root, "grade");
    await mkdir(join(agent, "sub"), { recursive: true });
    await mkdir(join(agent, "node_modules"));
    await mkdir(grade);
    await writeFile(join(agent, "x"), "x\n");
    await symlink("../x", join(agent, "sub", "rel"));
    await copyAgentWorkspace(agent, grade);
    assert.equal(await readlink(join(grade, "sub", "rel")), "../x");
    assert.equal(await read(join(grade, "sub", "rel")), "x\n");
    assert.equal(await exists(join(grade, "node_modules")), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
