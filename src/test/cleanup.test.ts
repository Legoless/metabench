import { test } from "node:test";
import assert from "node:assert/strict";
import {
  cleanupMode,
  keepContainers,
  removeTrackedImages,
  trackImageForCleanup,
} from "../runner/cleanup.js";

test("cleanupMode defaults to container and accepts the three modes", () => {
  assert.equal(cleanupMode({}), "container");
  assert.equal(cleanupMode({ METABENCH_CLEANUP: "" }), "container");
  assert.equal(cleanupMode({ METABENCH_CLEANUP: "none" }), "none");
  assert.equal(cleanupMode({ METABENCH_CLEANUP: " container " }), "container");
  assert.equal(cleanupMode({ METABENCH_CLEANUP: "full" }), "full");
});

test("keepContainers is true only for cleanup=none", () => {
  assert.equal(keepContainers({ METABENCH_CLEANUP: "none" }), true);
  assert.equal(keepContainers({}), false);
  assert.equal(keepContainers({ METABENCH_CLEANUP: "full" }), false);
});

test("cleanupMode rejects unknown modes", () => {
  assert.throws(
    () => cleanupMode({ METABENCH_CLEANUP: "everything" }),
    /invalid cleanup mode "everything" \(expected none, container, or full\)/,
  );
});

test("keepContainers never throws — an invalid mode falls back to the default policy", () => {
  // Deep seams call this mid-run, after containers exist; a throw there would
  // leak the artifacts cleanup exists to remove. Only `metabench run` validates.
  assert.equal(keepContainers({ METABENCH_CLEANUP: "bogus" }), false);
});

test("removeTrackedImages removes newest-first, dedupes, and drains the registry", async () => {
  trackImageForCleanup("metabench-benchmark-a:latest");
  trackImageForCleanup("metabench-agent-x-a:latest");
  trackImageForCleanup("metabench-agent-x-a:latest");
  const removed: string[] = [];
  await removeTrackedImages(async (ref) => {
    removed.push(ref);
  });
  // Agent images build FROM the benchmark image: children must go first.
  assert.deepEqual(removed, ["metabench-agent-x-a:latest", "metabench-benchmark-a:latest"]);

  removed.length = 0;
  await removeTrackedImages(async (ref) => {
    removed.push(ref);
  });
  assert.deepEqual(removed, []);
});

test("removeTrackedImages attempts every ref and aggregates failures", async () => {
  trackImageForCleanup("metabench-benchmark-b:latest");
  trackImageForCleanup("metabench-agent-y-b:latest");
  const attempted: string[] = [];
  await assert.rejects(
    removeTrackedImages(async (ref) => {
      attempted.push(ref);
      throw new Error(`rmi failed for ${ref}`);
    }),
    (err: unknown) => err instanceof AggregateError && err.errors.length === 2,
  );
  assert.deepEqual(attempted, ["metabench-agent-y-b:latest", "metabench-benchmark-b:latest"]);
});
