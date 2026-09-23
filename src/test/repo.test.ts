import { test } from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exec } from "../util/exec.js";
import { isRemoteUrl, materializeRepo, sanitizeGitSource } from "../runner/repo.js";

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

function errorText(error: unknown): string {
  if (error instanceof AggregateError) {
    return [error.message, ...error.errors.map(errorText)].join("\n");
  }
  return error instanceof Error ? error.message : String(error);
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

async function withCloneHook(hook: string, run: () => Promise<void>): Promise<void> {
  const wrapperDir = await mkdtemp(join(tmpdir(), "metabench-git-wrapper-"));
  const wrapper = join(wrapperDir, "git");
  const resolvedGit = await exec("sh", ["-c", "command -v git"], { env: GIT_ENV, timeoutMs: 15_000 });
  assert.equal(resolvedGit.exitCode, 0);
  await writeFile(
    wrapper,
    `#!/bin/sh
${JSON.stringify(resolvedGit.stdout.trim())} "$@"
status=$?
if [ "$1" = clone ] && [ "$status" -eq 0 ]; then
  for arg do dest=$arg; done
  ${hook}
fi
exit "$status"
`,
    { encoding: "utf8", mode: 0o700 },
  );
  const previousPath = process.env.PATH;
  process.env.PATH = `${wrapperDir}:${previousPath ?? ""}`;
  try {
    await run();
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    await rm(wrapperDir, { recursive: true, force: true });
  }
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

test("sanitizeGitSource removes URL credentials while preserving SSH usernames", () => {
  assert.equal(
    sanitizeGitSource("https://alice:p%40ss@example.com/acme/widget.git?access_token=secret#release"),
    "https://example.com/acme/widget.git",
  );
  assert.equal(
    sanitizeGitSource("deploy@example.com:acme/widget.git?access_token=secret#release"),
    "deploy@example.com:acme/widget.git",
  );
  assert.equal(
    sanitizeGitSource("ssh://git:password@example.com/acme/widget.git?token=secret#credential"),
    "ssh://git@example.com/acme/widget.git",
  );
  assert.equal(
    sanitizeGitSource("git+ssh://deploy@example.com/acme/widget.git"),
    "git+ssh://deploy@example.com/acme/widget.git",
  );
  assert.equal(
    sanitizeGitSource("deploy:password@example.com:acme/widget.git#credential"),
    "deploy@example.com:acme/widget.git",
  );
  assert.equal(sanitizeGitSource("./vendor/widget?variant=local"), "./vendor/widget?variant=local");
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

test("remote workspace credentials are absent from provenance and retained git metadata", async () => {
  const src = await makeSourceRepo();
  const destDir = await freshDest();
  const rawSource = `file://alice:supersecret@localhost${src.dir}`;
  const safeSource = `file://localhost${src.dir}`;
  try {
    const repo = await materializeRepo({
      source: rawSource,
      history: "keep",
      destDir,
      benchmarkDir: tmpdir(),
    });
    assert.equal(repo.source, safeSource);
    assert.equal(repo.resolvedSource, safeSource);
    assert.equal(await git(["remote", "get-url", "origin"], destDir), safeSource);
    assert.doesNotMatch(JSON.stringify(repo), /alice|supersecret/);
  } finally {
    await rm(src.dir, { recursive: true, force: true });
    await rm(destDir, { recursive: true, force: true });
  }
});

test("history=keep retains an SSH username but not URL credentials", async () => {
  const src = await makeSourceRepo();
  const destDir = await freshDest();
  const rawSource = "ssh://git:supersecret@example.invalid/acme/widget.git?token=querysecret#fragmentsecret";
  const safeSource = "ssh://git@example.invalid/acme/widget.git";
  const envKeys = ["GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0"] as const;
  const previous = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
  try {
    let repo;
    try {
      process.env.GIT_CONFIG_COUNT = "1";
      process.env.GIT_CONFIG_KEY_0 = `url.file://localhost${src.dir}.insteadOf`;
      process.env.GIT_CONFIG_VALUE_0 = rawSource;
      repo = await materializeRepo({
        source: rawSource,
        history: "keep",
        destDir,
        benchmarkDir: tmpdir(),
      });
    } finally {
      for (const key of envKeys) {
        const value = previous[key];
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
    assert.equal(repo.source, safeSource);
    assert.equal(repo.resolvedSource, safeSource);
    assert.equal(await git(["remote", "get-url", "origin"], destDir), safeSource);
    const reflog = await readFile(join(destDir, ".git", "logs", "HEAD"), "utf8");
    assert.doesNotMatch(reflog, /supersecret|querysecret|fragmentsecret/);
  } finally {
    await rm(src.dir, { recursive: true, force: true });
    await rm(destDir, { recursive: true, force: true });
  }
});

test("history=keep sanitizes clone reflogs and FETCH_HEAD without deleting them", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-repo-credentials-"));
  const srcDir = join(root, "src?token=querysecret");
  const destDir = join(root, "work");
  await mkdir(srcDir);
  try {
    await git(["-c", "init.defaultBranch=main", "init", "--quiet"], srcDir);
    await writeFile(join(srcDir, "a.txt"), "alpha\n", "utf8");
    await git(["add", "--all"], srcDir);
    await git(["commit", "--quiet", "-m", "first"], srcDir);
    const commit = await git(["rev-parse", "HEAD"], srcDir);
    await git(["update-ref", "refs/hidden/test", commit], srcDir);

    const rawSource = `file://alice:supersecret@localhost${srcDir}`;
    const safeSource = `file://localhost${root}/src`;
    await materializeRepo({
      source: rawSource,
      ref: "refs/hidden/test",
      history: "keep",
      destDir,
      benchmarkDir: root,
    });

    const metadata = await Promise.all([
      readFile(join(destDir, ".git", "FETCH_HEAD"), "utf8"),
      readFile(join(destDir, ".git", "logs", "HEAD"), "utf8"),
      readFile(join(destDir, ".git", "logs", "refs", "heads", "main"), "utf8"),
      readFile(join(destDir, ".git", "logs", "refs", "remotes", "origin", "HEAD"), "utf8"),
    ]);
    assert.doesNotMatch(metadata.join("\n"), /alice|supersecret|querysecret/);
    assert.match(metadata[0], /refs\/hidden\/test/);
    assert.match(metadata[1], new RegExp(`clone: from ${safeSource.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
    assert.equal(await git(["rev-list", "--count", "HEAD"], destDir), "1");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("squash commit labels use the credential-free workspace source", async () => {
  const src = await makeSourceRepo();
  const destDir = await freshDest();
  const rawSource = `file://alice:supersecret@localhost${src.dir}`;
  try {
    await materializeRepo({
      source: rawSource,
      history: "squash",
      destDir,
      benchmarkDir: tmpdir(),
    });
    const subject = await git(["log", "-1", "--format=%s"], destDir);
    assert.doesNotMatch(subject, /alice|supersecret/);
    assert.match(subject, /file:\/\/localhost/);
  } finally {
    await rm(src.dir, { recursive: true, force: true });
    await rm(destDir, { recursive: true, force: true });
  }
});

test("clone failures do not expose workspace URL credentials", async () => {
  const destDir = await freshDest();
  const rawSource = "file://alice:supersecret@localhost/definitely/missing/metabench-repo?token=qalpha'qbeta<qgamma\"qdelta";
  try {
    await assert.rejects(
      materializeRepo({
        source: rawSource,
        history: "strip",
        destDir,
        benchmarkDir: tmpdir(),
      }),
      (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        assert.doesNotMatch(message, /alice|supersecret|token|qalpha|qbeta|qgamma|qdelta/);
        assert.match(message, /file:\/\/localhost/);
        return true;
      },
    );
  } finally {
    await rm(destDir, { recursive: true, force: true });
  }
});

test("a source that asks for credentials fails fast instead of prompting", async (t) => {
  const server = createServer((_req, res) => {
    res.writeHead(401, { "WWW-Authenticate": 'Basic realm="private"' }).end();
  });
  await new Promise<void>((listening) => server.listen(0, "127.0.0.1", listening));
  const destDir = await freshDest();
  // No host credential helper or askpass program may answer for this source.
  const isolated: Record<string, string | undefined> = {
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_ASKPASS: undefined,
    SSH_ASKPASS: undefined,
  };
  const saved = Object.fromEntries(Object.keys(isolated).map((key) => [key, process.env[key]]));
  const apply = (values: Record<string, string | undefined>): void => {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  apply(isolated);
  t.after(async () => {
    apply(saved);
    server.close();
    await rm(destDir, { recursive: true, force: true });
  });
  await assert.rejects(
    materializeRepo({
      source: `http://127.0.0.1:${(server.address() as AddressInfo).port}/private.git`,
      history: "strip",
      destDir,
      benchmarkDir: tmpdir(),
    }),
    /terminal prompts disabled/,
  );
});

test("failed materialization repairs and removes a partial credentialed clone", async () => {
  const src = await makeSourceRepo();
  const sourceDir = `${src.dir}?token=querysecret`;
  await rename(src.dir, sourceDir);
  const parent = await mkdtemp(join(tmpdir(), "metabench-failed-clone-"));
  const destDir = join(parent, "work");
  const rawSource = `file://alice:supersecret@localhost${sourceDir}`;
  try {
    await withCloneHook('chmod 000 "$dest/.git"', async () => {
      await assert.rejects(
        materializeRepo({
          source: rawSource,
          ref: "refs/does-not-exist",
          history: "keep",
          destDir,
          benchmarkDir: tmpdir(),
        }),
        (error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          assert.doesNotMatch(message, /alice|supersecret|querysecret/);
          return true;
        },
      );
    });
    assert.equal(await exists(destDir), false, "materialization owns removal of its partial clone");
  } finally {
    await chmod(join(destDir, ".git"), 0o700).catch(() => {});
    await rm(parent, { recursive: true, force: true });
    await rm(sourceDir, { recursive: true, force: true });
  }
});

test("failed materialization sanitizes a partial clone when removal cannot finish", async () => {
  const src = await makeSourceRepo();
  const sourceDir = `${src.dir}?token=querysecret`;
  await rename(src.dir, sourceDir);
  const parent = await mkdtemp(join(tmpdir(), "metabench-stranded-clone-"));
  const destDir = join(parent, "work");
  const rawSource = `file://alice:supersecret@localhost${sourceDir}`;
  let failure: unknown;
  try {
    await withCloneHook('chmod 500 "$dest/.."', async () => {
      try {
        await materializeRepo({
          source: rawSource,
          ref: "refs/does-not-exist",
          history: "keep",
          destDir,
          benchmarkDir: tmpdir(),
        });
      } catch (error) {
        failure = error;
      }
    });
    assert.ok(
      failure instanceof AggregateError,
      `expected cleanup failure, got ${failure instanceof Error ? `${failure.name}: ${failure.message}` : String(failure)}`,
    );
    const messages = errorText(failure);
    assert.doesNotMatch(messages, /alice|supersecret|querysecret/);
    assert.match(messages, /materialization and cleanup failed/);

    await chmod(parent, 0o700);
    assert.equal(await exists(destDir), true, "the forced removal failure must leave the sanitized clone");
    const config = await readFile(join(destDir, ".git", "config"), "utf8");
    assert.doesNotMatch(config, /alice|supersecret|querysecret/);
    assert.match(config, /file:\/\/localhost/);
  } finally {
    await chmod(parent, 0o700).catch(() => {});
    await rm(parent, { recursive: true, force: true });
    await rm(sourceDir, { recursive: true, force: true });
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

test("an option-shaped ref is never parsed as a git option", async () => {
  const src = await makeSourceRepo();
  const destDir = await freshDest();
  const marker = join(src.dir, "PWNED");
  try {
    await assert.rejects(() =>
      materializeRepo({
        source: src.dir,
        ref: `--upload-pack=touch ${marker}; git-upload-pack`,
        history: "strip",
        destDir,
        benchmarkDir: tmpdir(),
      }),
    );
    assert.equal(await exists(marker), false, "the ref must not run a host command");
  } finally {
    await rm(src.dir, { recursive: true, force: true });
    await rm(destDir, { recursive: true, force: true });
  }
});

test("history=squash ignores the user's global hooks and init templates", async () => {
  const src = await makeSourceRepo();
  const destDir = await freshDest();
  const configDir = await mkdtemp(join(tmpdir(), "metabench-global-config-"));
  const marker = join(configDir, "hook-ran");
  const hooksDir = join(configDir, "hooks");
  const templateDir = join(configDir, "template");
  await mkdir(hooksDir);
  await mkdir(join(templateDir, "hooks"), { recursive: true });
  for (const hook of ["pre-commit", "post-commit"]) {
    await writeFile(join(hooksDir, hook), `#!/bin/sh\ntouch ${JSON.stringify(marker)}\nexit 1\n`, { mode: 0o755 });
  }
  await writeFile(join(templateDir, "hooks", "pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const globalConfig = join(configDir, "config");
  await writeFile(globalConfig, `[core]\n\thooksPath = ${hooksDir}\n[init]\n\ttemplateDir = ${templateDir}\n`);
  const previous = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = globalConfig;
  try {
    await materializeRepo({ source: src.dir, history: "squash", destDir, benchmarkDir: tmpdir() });
    assert.equal(await exists(marker), false, "a global hook must not run during the squash re-init");
    assert.equal(await exists(join(destDir, ".git", "hooks", "pre-commit")), false, "no template hook is copied");
    assert.equal(await git(["rev-list", "--count", "HEAD"], destDir), "1");
  } finally {
    if (previous === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = previous;
    await rm(src.dir, { recursive: true, force: true });
    await rm(destDir, { recursive: true, force: true });
    await rm(configDir, { recursive: true, force: true });
  }
});
