import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  contentSha,
  fingerprintOptionalDirectory,
  promptDigestForContentSha,
} from "../runner/orchestrator.js";
import type { MaterializedRepo } from "../runner/repo.js";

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
