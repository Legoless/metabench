import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { workspacePreparationDockerfile } from "../runner/docker.js";
import { loadManifest, resolveDockerConfig, findInstruction } from "../benchmarks/manifest.js";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SWIFT_BENCHMARKS = ["coingen/cn0", "coingen/cn1", "mining/randomx"];
const SWIFT_PREPARE =
  "swift package resolve --scratch-path /tmp/swiftpm-build && rm -rf /tmp/swiftpm-build";

test("workspace preparation Dockerfile owns the mount and working directory", () => {
  assert.equal(
    workspacePreparationDockerfile(SWIFT_PREPARE),
    [
      "# syntax=docker/dockerfile:1",
      "ARG BASE_IMAGE",
      "FROM ${BASE_IMAGE}",
      `RUN --mount=type=bind,from=workspace,target=/workspace,ro cd /workspace && ${SWIFT_PREPARE}`,
      "",
    ].join("\n"),
  );
});

for (const slug of SWIFT_BENCHMARKS) {
  test(`${slug} keeps its Dockerfile to the base image`, async () => {
    const benchmarkDir = join(repoRoot, "benchmarks", slug);
    const loaded = await loadManifest(join(benchmarkDir, "benchmark.json"));

    assert.equal(await readFile(join(benchmarkDir, "Dockerfile"), "utf8"), "FROM swift:6.1-jammy\n");
    assert.equal(resolveDockerConfig(loaded.manifest, findInstruction(loaded.manifest)).prepare, SWIFT_PREPARE);
  });
}
