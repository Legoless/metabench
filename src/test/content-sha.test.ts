import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import type { HarnessAdapter } from "../adapters/types.js";
import { loadManifest } from "../benchmarks/manifest.js";
import {
  contentSha,
  fingerprintOptionalDirectory,
  metabenchCommitSha,
  promptDigestForContentSha,
  runBenchmark,
} from "../runner/orchestrator.js";
import type { MaterializedRepo } from "../runner/repo.js";
import { exec } from "../util/exec.js";

const repo: MaterializedRepo = {
  dir: "/tmp/repo",
  source: "https://example.com/repo.git",
  resolvedSource: "https://example.com/repo.git",
  ref: "abc",
  resolvedCommit: "0123456789abcdef0123456789abcdef01234567",
  history: "strip",
  remote: true,
};

function shortSha(input: string): string {
  return createHash("sha256").update(input).digest("hex").slice(0, 16);
}

test("contentSha preserves fingerprint for local prompt benchmarks", () => {
  assert.equal(contentSha("benchfingerprint", undefined, undefined), "benchfingerprint");
});

test("contentSha folds git workspace commit when prompt is local or snapshotted", () => {
  assert.equal(
    contentSha("benchfingerprint", repo, undefined),
    shortSha(`benchfingerprint|${repo.resolvedCommit}`),
  );
});

test("contentSha folds prompt digest only for external live prompt sources", () => {
  assert.equal(
    contentSha("benchfingerprint", repo, "promptdigest"),
    shortSha(`benchfingerprint|${repo.resolvedCommit}|promptdigest`),
  );
  assert.equal(
    contentSha("benchfingerprint", undefined, "promptdigest"),
    shortSha("benchfingerprint||promptdigest"),
  );
});

test("missing and empty shared directories have the same fingerprint", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-content-sha-"));
  try {
    const shared = join(root, "_shared");
    const missing = await fingerprintOptionalDirectory(shared);
    await mkdir(shared);
    assert.equal(await fingerprintOptionalDirectory(shared), missing);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a nested .DS_Store does not change the content fingerprint", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-content-sha-"));
  try {
    await mkdir(join(root, "judge"));
    await writeFile(join(root, "judge", "run.sh"), "#!/bin/sh\n");
    const clean = await fingerprintOptionalDirectory(root);
    await writeFile(join(root, "judge", ".DS_Store"), "finder state");
    assert.equal(await fingerprintOptionalDirectory(root), clean);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("runBenchmark refuses a results dir inside the fingerprinted benchmark dir", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-results-inside-"));
  try {
    const dir = join(root, "suite", "task");
    await mkdir(join(dir, "workspace"), { recursive: true });
    await writeFile(join(dir, "prompt.md"), "task\n");
    await writeFile(
      join(dir, "benchmark.json"),
      JSON.stringify({ suite: "suite", id: "task", title: "t", output: { files: ["a.txt"] } }),
    );
    const loaded = await loadManifest(join(dir, "benchmark.json"));
    for (const resultsRoot of [join(dir, "results"), join(root, "suite", "_shared", "results")]) {
      await assert.rejects(
        runBenchmark({
          loaded,
          adapter: { name: "content-sha-fixture", settings: { effort: "not_applicable" } } as HarnessAdapter,
          resultsRoot,
          metabenchVersion: "test",
          repeat: 1,
        }),
        /results dir .* is inside .*tamper check/,
      );
      await assert.rejects(stat(resultsRoot), "nothing is written before the refusal");
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("metabench.commit is recorded only for Metabench's own checkout", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-commit-"));
  const env = {
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.com",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.com",
    GIT_CONFIG_GLOBAL: "/dev/null",
  };
  try {
    const nested = join(root, "node_modules", "metabench");
    await mkdir(nested, { recursive: true });
    for (const args of [["init", "--quiet"], ["commit", "--quiet", "--allow-empty", "-m", "host"]]) {
      assert.equal((await exec("git", args, { cwd: root, env, timeoutMs: 30_000 })).exitCode, 0);
    }
    assert.match((await metabenchCommitSha(root)) ?? "", /^[0-9a-f]{40}$/);
    assert.equal(await metabenchCommitSha(nested), undefined, "an enclosing project's HEAD is not Metabench's");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("promptDigestForContentSha returns only unsnapshotted GitHub issue digests", () => {
  assert.equal(
    promptDigestForContentSha({
      promptArtifact: {
        text: "local",
        digest: "localdigest",
        label: "prompt.md",
        source: { type: "file", path: "prompt.md", digest: "localdigest" },
      },
    }),
    undefined,
  );
  assert.equal(
    promptDigestForContentSha({
      promptArtifact: {
        text: "snapshot",
        digest: "snapshotdigest",
        label: "prompt_source.github_issue https://github.com/a/b/issues/1",
        source: {
          type: "github_issue",
          url: "https://github.com/a/b/issues/1",
          api_url: "https://api.github.com/repos/a/b/issues/1",
          owner: "a",
          repo: "b",
          number: 1,
          title: "Title",
          state: "open",
          author: "author",
          labels: [],
          created_at: "2024-01-01T00:00:00Z",
          updated_at: "2024-01-01T00:00:00Z",
          digest: "snapshotdigest",
          snapshot_file: "issue-snapshot.json",
        },
      },
    }),
    undefined,
  );
  assert.equal(
    promptDigestForContentSha({
      promptArtifact: {
        text: "live",
        digest: "livedigest",
        label: "prompt_source.github_issue https://github.com/a/b/issues/1",
        source: {
          type: "github_issue",
          url: "https://github.com/a/b/issues/1",
          api_url: "https://api.github.com/repos/a/b/issues/1",
          owner: "a",
          repo: "b",
          number: 1,
          title: "Title",
          state: "open",
          author: "author",
          labels: [],
          created_at: "2024-01-01T00:00:00Z",
          updated_at: "2024-01-01T00:00:00Z",
          digest: "livedigest",
        },
      },
    }),
    "livedigest",
  );
});
