import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildBenchmarkViewer } from "../benchmarks/viewer.js";

test("benchmark viewer renders safe interactive details and maps image assets", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-viewer-"));
  const dir = join(root, "suite", "task");
  const title = "Viewer </script><script>alert('no')</script>";
  try {
    await mkdir(join(dir, "workspace"), { recursive: true });
    await mkdir(join(dir, ".omc"), { recursive: true });
    await writeFile(
      join(dir, "benchmark.json"),
      JSON.stringify({
        id: "task",
        title,
        language: "typescript",
        workspace: {
          type: "git",
          source: "https://alice:password@example.com/repo.git?access_token=secret-token",
          history: "strip",
        },
        output: { files: ["answer.ts"] },
        docker: { build_args: { API_TOKEN: "build-secret" } },
      }),
      "utf8",
    );
    await writeFile(join(dir, "prompt.md"), "# Runtime prompt\n", "utf8");
    await writeFile(join(dir, "workspace", "answer.ts"), "export const answer = 42;\n", "utf8");
    for (let index = 0; index < 5; index += 1) {
      await writeFile(join(dir, "workspace", `large-${index}.txt`), Buffer.alloc(900 * 1024, 97));
    }
    const manyDir = join(dir, "workspace", "many");
    await mkdir(manyDir);
    for (let start = 0; start < 1001; start += 100) {
      await Promise.all(
        Array.from({ length: Math.min(100, 1001 - start) }, (_, offset) =>
          writeFile(join(manyDir, `${start + offset}.txt`), ""),
        ),
      );
    }
    await writeFile(join(dir, "preview.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    await writeFile(join(dir, ".omc", "secret.json"), "{\"secret\":\"do not embed\"}", "utf8");

    const viewer = await buildBenchmarkViewer([
      {
        suite: "suite",
        task: "task; touch /tmp/pwned",
        root,
        manifestPath: join(dir, "benchmark.json"),
      },
    ]);

    assert.match(viewer.html, /^<!doctype html>/);
    assert.match(viewer.html, /--signal:#cdf24a/);
    assert.match(viewer.html, /id="modal"/);
    assert.match(viewer.html, /suite\/task; touch \/tmp\/pwned/);
    assert.match(viewer.html, /Runtime prompt/);
    assert.match(viewer.html, /export const answer = 42/);
    assert.doesNotMatch(viewer.html, /metabench run --harness codex --benchmark .*touch \/tmp\/pwned/);
    assert.match(viewer.html, /rename suite\/task to portable slug characters to enable copying/);
    assert.ok(!viewer.html.includes(title), "inline benchmark JSON must escape closing script tags");
    assert.match(viewer.html, /Viewer \\u003c\/script>/);
    assert.doesNotMatch(viewer.html, /do not embed/);
    assert.doesNotMatch(viewer.html, /alice:password|access_token|secret-token|build-secret/);
    assert.match(viewer.html, /https:\/\/example\.com\/repo\.git/);
    assert.match(viewer.html, /\[REDACTED\]/);
    assert.match(viewer.html, /viewer text preview budget of 4 MiB reached/);
    assert.match(viewer.html, /file listing limit reached/);
    assert.equal(viewer.assets.size, 1);
    assert.equal(viewer.assets.get("/asset/0")?.path, join(dir, "preview.png"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
