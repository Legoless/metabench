import { after, test } from "node:test";
import assert from "node:assert/strict";
import type { execFileSync } from "node:child_process";
import fs, { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  cleanupMode,
  forgetCleanupArtifact,
  journalCleanupArtifact,
  keepContainers,
  recoverCleanupJournals,
  removeOwnContainersSync,
  removeTrackedImages,
  trackImageForCleanup,
  type CleanupArtifact,
} from "../runner/cleanup.js";

const cleanupJournalDir = mkdtempSync(join(tmpdir(), "metabench-cleanup-test-"));
process.env.METABENCH_CLEANUP_JOURNAL_DIR = cleanupJournalDir;
after(() => {
  delete process.env.METABENCH_CLEANUP_JOURNAL_DIR;
  rmSync(cleanupJournalDir, { recursive: true, force: true });
});

// Another process's journal, written straight to disk: this process cannot
// journal under a foreign pid, and a live neighbour is exactly what image
// protection and recovery deferral have to notice.
function writeForeignJournal(directory: string, pid: number, artifacts: CleanupArtifact[]): string {
  const path = join(directory, `${pid}-${pid.toString(16)}beef.json`);
  writeFileSync(path, `${JSON.stringify({ schema: "metabench/cleanup-journal/v1", pid, artifacts })}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  return path;
}

async function removeJournalAfterNextListing<T>(
  directory: string,
  journalPath: string,
  run: () => Promise<T>,
): Promise<T> {
  const original = fs.readdirSync;
  let removed = false;
  fs.readdirSync = ((...args: unknown[]) => {
    const entries = Reflect.apply(original, fs, args);
    if (!removed && args[0] === directory) {
      removed = true;
      rmSync(journalPath);
    }
    return entries;
  }) as typeof fs.readdirSync;
  syncBuiltinESMExports();
  try {
    return await run();
  } finally {
    fs.readdirSync = original;
    syncBuiltinESMExports();
    assert.equal(removed, true, "the test must remove the journal after listing it");
  }
}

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

// A hard kill (SIGKILL, power loss) skips every finally block, so the journal is
// the only record of what this process created. Recovery is what the next
// `metabench run` uses to reap it.
test("recoverCleanupJournals reaps a dead owner's artifacts and defers a live one's", async () => {
  const dir = mkdtempSync(join(tmpdir(), "metabench-cleanup-recover-"));
  const credentialHome = join(tmpdir(), "metabench-claude-code-seed-abc123");
  const artifacts: CleanupArtifact[] = [
    { kind: "container", ref: "metabench-agent-dead", action: "remove" },
    { kind: "image", ref: "metabench-scratch-dead:latest", action: "remove" },
    { kind: "network", ref: "metabench-net-dead", action: "remove" },
    { kind: "path", ref: credentialHome, action: "remove" },
    // cleanup=full bookkeeping: the owner keeps this image, so recovery drops
    // the entry without touching the image.
    { kind: "image", ref: "metabench-benchmark-cached:latest", action: "keep" },
  ];
  for (const artifact of artifacts) journalCleanupArtifact(artifact, dir);

  const live = await recoverCleanupJournals(async () => {}, {
    directory: dir,
    isProcessLive: () => true,
  });
  assert.deepEqual(live, { recovered: 0, deferred: 0 }, "a live owner still owns its artifacts");

  const reaped: CleanupArtifact[] = [];
  const dead = await recoverCleanupJournals(
    async (artifact) => {
      reaped.push(artifact);
    },
    { directory: dir, isProcessLive: () => false },
  );
  assert.deepEqual(dead, { recovered: 4, deferred: 0 });
  assert.deepEqual(reaped, artifacts.slice(0, 4).reverse());

  // Journals are cleared as they are reaped, so a second pass is a no-op.
  const again = await recoverCleanupJournals(
    async () => {
      throw new Error("nothing left to recover");
    },
    { directory: dir, isProcessLive: () => false },
  );
  assert.deepEqual(again, { recovered: 0, deferred: 0 });
  rmSync(dir, { recursive: true, force: true });
});

test("recoverCleanupJournals defers an image a live process still needs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "metabench-cleanup-shared-"));
  const shared = "metabench-benchmark-shared:latest";
  writeForeignJournal(dir, 1, [{ kind: "image", ref: shared, action: "remove" }]);
  writeForeignJournal(dir, 2, [{ kind: "image", ref: shared, action: "remove" }]);

  const reaped: string[] = [];
  // pid 1 is alive and still building on the shared image; pid 2 is gone.
  const result = await recoverCleanupJournals(
    async (artifact) => {
      reaped.push(artifact.ref);
    },
    { directory: dir, isProcessLive: (pid) => pid === 1 },
  );
  assert.deepEqual(result, { recovered: 0, deferred: 1 });
  assert.deepEqual(reaped, [], "removing a shared image would break the live run");
  rmSync(dir, { recursive: true, force: true });
});

test("recoverCleanupJournals ignores a journal removed after directory listing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "metabench-cleanup-race-"));
  const journal = writeForeignJournal(dir, 1, [
    { kind: "container", ref: "metabench-agent-gone", action: "remove" },
  ]);
  try {
    const result = await removeJournalAfterNextListing(dir, journal, () =>
      recoverCleanupJournals(async () => {
        throw new Error("a vanished journal has nothing to recover");
      }, { directory: dir, isProcessLive: () => false }),
    );
    assert.deepEqual(result, { recovered: 0, deferred: 0 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("recoverCleanupJournals still rejects corrupt and unsafe journals", async () => {
  const dir = mkdtempSync(join(tmpdir(), "metabench-cleanup-invalid-"));
  const journal = join(dir, "1-deadbeef.json");
  try {
    writeFileSync(journal, "not json\n", { mode: 0o600 });
    await assert.rejects(
      recoverCleanupJournals(async () => {}, { directory: dir }),
      /invalid cleanup journal/,
    );

    writeFileSync(
      journal,
      `${JSON.stringify({ schema: "metabench/cleanup-journal/v1", pid: 1, artifacts: [] })}\n`,
    );
    chmodSync(journal, 0o644);
    await assert.rejects(
      recoverCleanupJournals(async () => {}, { directory: dir }),
      /unsafe cleanup journal/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("removeTrackedImages skips an image another live process journaled", async () => {
  const shared = "metabench-benchmark-concurrent:latest";
  const foreign = writeForeignJournal(cleanupJournalDir, process.pid, [
    { kind: "image", ref: shared, action: "keep" },
  ]);
  trackImageForCleanup(shared);
  trackImageForCleanup("metabench-agent-solo:latest");
  const removed: string[] = [];
  await removeTrackedImages(async (ref) => {
    removed.push(ref);
  });
  assert.deepEqual(removed, ["metabench-agent-solo:latest"]);

  rmSync(foreign, { force: true });
  trackImageForCleanup(shared);
  removed.length = 0;
  await removeTrackedImages(async (ref) => {
    removed.push(ref);
  });
  assert.deepEqual(removed, [shared], "protection lifts once the other process is done");
});

test("removeTrackedImages ignores a foreign journal removed after directory listing", async () => {
  const shared = "metabench-benchmark-vanished:latest";
  const foreign = writeForeignJournal(cleanupJournalDir, process.pid, [
    { kind: "image", ref: shared, action: "keep" },
  ]);
  trackImageForCleanup(shared);
  const removed: string[] = [];
  await removeJournalAfterNextListing(cleanupJournalDir, foreign, () =>
    removeTrackedImages(async (ref) => {
      removed.push(ref);
    }),
  );
  assert.deepEqual(removed, [shared]);
});

test("the journal only accepts temp paths Metabench itself creates", () => {
  const dir = mkdtempSync(join(tmpdir(), "metabench-cleanup-paths-"));
  for (const ref of [
    join(tmpdir(), "unrelated-dir"),
    join(tmpdir(), "metabench-proxy-abc", "nested"),
    "metabench-proxy-relative",
    "/etc",
  ]) {
    assert.throws(
      () => journalCleanupArtifact({ kind: "path", ref, action: "remove" }, dir),
      /invalid cleanup journal path/,
      `must refuse ${ref}`,
    );
  }
  rmSync(dir, { recursive: true, force: true });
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

test("a forced exit removes this process's journaled containers and only stops kept ones", () => {
  const artifacts: CleanupArtifact[] = [
    { kind: "container", ref: "metabench-harness-forced", action: "remove" },
    { kind: "container", ref: "metabench-kept-forced", action: "stop" },
    { kind: "network", ref: "metabench-net-forced", action: "remove" },
  ];
  for (const artifact of artifacts) journalCleanupArtifact(artifact);
  const calls: string[][] = [];
  try {
    removeOwnContainersSync(((file: string, args: readonly string[]) => {
      calls.push([file, ...args]);
      throw new Error("docker unavailable"); // best effort: never propagates
    }) as unknown as typeof execFileSync);
  } finally {
    for (const artifact of artifacts) forgetCleanupArtifact(artifact);
  }
  // Earlier tests in this process may have journaled containers of their own.
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0]!.slice(0, 3), ["docker", "rm", "-f"]);
  assert.ok(calls[0]!.includes("metabench-harness-forced"));
  assert.ok(!calls[0]!.includes("metabench-kept-forced"), "a cleanup=none container is stopped, not removed");
  assert.deepEqual(calls[1], ["docker", "kill", "metabench-kept-forced"]);
  assert.ok(!calls.flat().includes("metabench-net-forced"), "networks are left to the next run's recovery");
});
