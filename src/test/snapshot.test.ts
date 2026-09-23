import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ConsumptionPlan } from "../results/plan.js";
import type { RunArtifact, RunResult } from "../results/schema.js";
import {
  CONSUMPTION_SNAPSHOT_SCHEMA,
  deltaConsumption,
  mergeSnapshotResults,
  parseConsumptionSnapshot,
  parseIsoWeek,
  readSnapshot,
  recordConsumptionSnapshots,
  recordHarnessConsumptionAfterRun,
  recordSupportedHarnessSnapshots,
  resolveSnapshotDir,
  resolveSnapshotPeriod,
} from "../results/snapshot.js";
import { emptyConsumptionTotals } from "../results/consumption.js";

function makeRun(overrides: {
  run_id?: string;
  harness?: string;
  timestamp?: string;
  tokens_in?: number;
  tokens_out?: number;
} = {}): RunResult {
  return {
    schema: "metabench/result/v1",
    run_id: overrides.run_id ?? "run-1",
    repeat_index: 0,
    timestamp: overrides.timestamp ?? "2026-06-15T10:30:00.000Z",
    metabench: { version: "0.1.0" },
    host: { os: "linux", arch: "arm64", cpu: "test", cores: 8 },
    benchmark: {
      suite: "examples",
      task: "sha256-node",
      instruction: "default",
      manifest_sha: "0".repeat(64),
      content_sha: "1".repeat(64),
    },
    harness: { name: overrides.harness ?? "claude-code", version: "1.0.0", model: "claude-opus-5" },
    execution: { isolated: true },
    run_cost: {
      wall_clock_seconds: 60,
      adapter_reported_wall_clock_seconds: 55,
      tokens_in: overrides.tokens_in ?? 1_000_000,
      tokens_out: overrides.tokens_out ?? 200_000,
      cache_read_tokens: 0,
      cache_creation_tokens: 0,
      cost_usd: 2,
      exit_reason: "success",
    },
    agent_claim: {
      contract_present: true,
      contract_valid: true,
      success: true,
      errors: [],
      outputs: [],
      files_unverified: [],
    },
    correctness: { completion: 1, missing_required_files: [] },
    artifacts: { judge: "judge.json" },
  };
}

function makeRunArtifact(overrides: Parameters<typeof makeRun>[0] = {}): RunArtifact {
  const { correctness, ...rest } = makeRun(overrides);
  return {
    ...rest,
    schema: "metabench/run/v1",
    missing_required_files: correctness.missing_required_files,
  };
}

function makePlan(repeats: number): ConsumptionPlan {
  return {
    schema: "metabench/plan/v1",
    generated_at: "2026-06-15T09:00:00.000Z",
    planned_start: "2026-06-15T10:00:00.000Z",
    timezone: "UTC",
    cells: [{
      harness: "claude-code",
      benchmark: "examples/sha256-node",
      model: "claude-opus-5",
      repeats,
      rate_source: "history",
      rate: {
        tokens_in: 1_000_000,
        tokens_out: 200_000,
        cache_read_tokens: 0,
        cache_creation_tokens: 0,
        wall_clock_seconds: 60,
        cost_usd: 2,
      },
    }],
  };
}

test("ISO week parsing and snapshot period resolution", () => {
  assert.equal(parseIsoWeek("2026-W25"), "2026-W25");
  assert.equal(parseIsoWeek("2026-W00"), undefined);
  assert.equal(parseIsoWeek("2026-W54"), undefined);
  assert.deepEqual(resolveSnapshotPeriod({ window: "week", week: "2026-W25" }), { period: "2026-W25" });
  assert.deepEqual(
    resolveSnapshotPeriod({ window: "hour", week: "2026-W25" }),
    { error: "--week is only valid with --window week" },
  );
  assert.deepEqual(
    resolveSnapshotPeriod({ window: "hour", period: "2026-06-15T10:32:00.000Z" }),
    { period: "2026-06-15T10:00:00.000Z" },
  );
  assert.deepEqual(
    resolveSnapshotPeriod({ window: "week", now: new Date("2026-06-17T12:00:00.000Z") }),
    { period: "2026-W25" },
  );
});

test("week-open before is frozen and after updates", async () => {
  const dir = await mkdtemp(join(tmpdir(), "metabench-snap-"));
  const plan = makePlan(2);
  const first = await recordConsumptionSnapshots({
    snapshotDir: dir,
    harness: "claude-code",
    window: "week",
    period: "2026-W25",
    plan,
    results: [makeRun()],
    now: new Date("2026-06-15T12:00:00.000Z"),
  });
  assert.equal(first.baseline, "empty");
  assert.equal(first.before.consumption.total.actual.repeats, 0);
  assert.equal(first.after.consumption.total.actual.repeats, 1);
  assert.equal(first.delta.total.actual.repeats, 1);
  assert.equal(first.delta.total.planned.repeats, 2);
  assert.ok(Math.abs((first.delta.total.usage.repeats ?? 0) - 0.5) < 1e-12);

  const second = await recordConsumptionSnapshots({
    snapshotDir: dir,
    harness: "claude-code",
    window: "week",
    period: "2026-W25",
    plan,
    results: [makeRun(), makeRun({ run_id: "run-2", timestamp: "2026-06-16T10:00:00.000Z" })],
    now: new Date("2026-06-16T18:00:00.000Z"),
  });
  assert.equal(second.baseline, "week-open");
  assert.equal(second.before.captured_at, first.before.captured_at);
  assert.equal(second.before.consumption.total.actual.repeats, 0);
  assert.equal(second.after.consumption.total.actual.repeats, 2);
  assert.equal(second.delta.total.actual.repeats, 2);
  assert.equal(second.after.captured_at, "2026-06-16T18:00:00.000Z");

  const frozen = JSON.parse(await readFile(join(dir, "claude-code", "weekly", "2026-W25", "before.json"), "utf8"));
  assert.equal(frozen.captured_at, first.before.captured_at);
  assert.equal(frozen.phase, "before");
  assert.equal(frozen.harness, "claude-code");
  const latestAfter = await readSnapshot(join(dir, "claude-code", "latest-after.json"));
  assert.equal(latestAfter?.consumption.total.actual.repeats, 2);
});

test("missing week-open before inherits the previous week's after", async () => {
  const dir = await mkdtemp(join(tmpdir(), "metabench-snap-prev-"));
  const plan = makePlan(2);
  await recordConsumptionSnapshots({
    snapshotDir: dir,
    harness: "claude-code",
    window: "week",
    period: "2026-W24",
    plan,
    results: [makeRun({ timestamp: "2026-06-10T10:00:00.000Z" })],
    now: new Date("2026-06-14T20:00:00.000Z"),
  });

  const next = await recordConsumptionSnapshots({
    snapshotDir: dir,
    harness: "claude-code",
    window: "week",
    period: "2026-W25",
    plan,
    results: [
      makeRun({ timestamp: "2026-06-10T10:00:00.000Z" }),
      makeRun({ run_id: "run-2", timestamp: "2026-06-16T10:00:00.000Z" }),
    ],
    now: new Date("2026-06-17T12:00:00.000Z"),
  });
  assert.equal(next.baseline, "previous-period");
  assert.equal(next.before.phase, "before");
  assert.equal(next.before.period, "2026-W25");
  assert.equal(next.before.consumption.total.actual.repeats, 1);
  assert.equal(next.after.consumption.total.actual.repeats, 2);
  assert.equal(next.delta.total.actual.repeats, 1);
  assert.ok(Math.abs((next.delta.total.usage.repeats ?? 0) - 0.5) < 1e-12);
});

test("a gap week inherits the latest earlier after, not an empty baseline", async () => {
  const dir = await mkdtemp(join(tmpdir(), "metabench-snap-gap-"));
  const w30 = makeRun({ timestamp: "2026-07-22T10:00:00.000Z" });
  await recordConsumptionSnapshots({
    snapshotDir: dir,
    harness: "claude-code",
    window: "week",
    period: "2026-W30",
    results: [w30],
    now: new Date("2026-07-22T11:00:00.000Z"),
  });
  // Nothing ran in W31.
  const w32 = await recordConsumptionSnapshots({
    snapshotDir: dir,
    harness: "claude-code",
    window: "week",
    period: "2026-W32",
    results: [w30, makeRun({ run_id: "run-2", timestamp: "2026-08-05T10:00:00.000Z" })],
    now: new Date("2026-08-05T11:00:00.000Z"),
  });
  assert.equal(w32.baseline, "previous-period");
  assert.equal(w32.delta.total.actual.repeats, 1, "W30 spend must not count again as W32 usage");
  assert.equal(w32.delta.total.actual.cost_usd, 2);
});

test("a zone-less --period hour is UTC regardless of the host timezone", () => {
  const saved = process.env.TZ;
  try {
    for (const tz of ["America/Los_Angeles", "Europe/Ljubljana"]) {
      process.env.TZ = tz;
      assert.deepEqual(
        resolveSnapshotPeriod({ window: "hour", period: "2026-06-15T10:00" }),
        { period: "2026-06-15T10:00:00.000Z" },
        tz,
      );
    }
  } finally {
    if (saved === undefined) delete process.env.TZ;
    else process.env.TZ = saved;
  }
});

test("delta consumption keeps planned totals and allows a negative actual", () => {
  const empty = emptyConsumptionTotals();
  const before = {
    window: "week" as const,
    timezone: "UTC" as const,
    buckets: [{
      key: "2026-W25",
      planned: { ...empty, repeats: 2 },
      actual: { ...empty, repeats: 3 },
      usage: {},
    }],
    total: {
      planned: { ...empty, repeats: 2 },
      actual: { ...empty, repeats: 3 },
      usage: {},
    },
  };
  const after = {
    window: "week" as const,
    timezone: "UTC" as const,
    planned_start: "2026-06-15T10:00:00.000Z",
    buckets: [{
      key: "2026-W25",
      planned: { ...empty, repeats: 2 },
      actual: { ...empty, repeats: 1 },
      usage: {},
    }],
    total: {
      planned: { ...empty, repeats: 2 },
      actual: { ...empty, repeats: 1 },
      usage: {},
    },
  };
  const delta = deltaConsumption(after, before);
  assert.equal(delta.total.planned.repeats, 2);
  assert.equal(delta.total.actual.repeats, -2);
  assert.equal(delta.total.usage.repeats, -1);
  assert.equal(delta.buckets[0]?.actual.repeats, -2);
});

test("parseConsumptionSnapshot rejects a foreign schema", () => {
  assert.equal(parseConsumptionSnapshot({ schema: "nope" }), undefined);
  assert.equal(parseConsumptionSnapshot({
    schema: CONSUMPTION_SNAPSHOT_SCHEMA,
    captured_at: "2026-06-15T12:00:00.000Z",
    phase: "after",
    window: "week",
    period: "2026-W25",
    timezone: "UTC",
    input: { result_count: 0, result_ids: [], results_sha256: "abc" },
    harness: "claude-code",
    consumption: { window: "hour", total: {} },
  }), undefined);
});

test("supported harness snapshots stay isolated and cover every named harness", async () => {
  const dir = await mkdtemp(join(tmpdir(), "metabench-snap-all-"));
  const plan: ConsumptionPlan = {
    schema: "metabench/plan/v1",
    generated_at: "2026-06-15T09:00:00.000Z",
    planned_start: "2026-06-15T10:00:00.000Z",
    timezone: "UTC",
    cells: [
      {
        harness: "claude-code",
        benchmark: "examples/sha256-node",
        repeats: 2,
        rate_source: "history",
        rate: { tokens_in: 1000, tokens_out: 0, cache_read_tokens: 0, cache_creation_tokens: 0, wall_clock_seconds: 60 },
      },
      {
        harness: "codex",
        benchmark: "examples/sha256-node",
        repeats: 1,
        rate_source: "none",
      },
    ],
  };
  const recorded = await recordSupportedHarnessSnapshots({
    snapshotDir: dir,
    window: "week",
    period: "2026-W25",
    supported: ["claude-code", "codex", "grok"],
    plan,
    results: [
      makeRun({ harness: "claude-code" }),
      makeRun({ run_id: "run-codex", harness: "codex", timestamp: "2026-06-16T10:00:00.000Z" }),
    ],
    now: new Date("2026-06-17T12:00:00.000Z"),
  });
  assert.deepEqual(recorded.harnesses.map((entry) => entry.harness), ["claude-code", "codex", "grok"]);
  const claude = recorded.harnesses.find((entry) => entry.harness === "claude-code");
  const codex = recorded.harnesses.find((entry) => entry.harness === "codex");
  const grok = recorded.harnesses.find((entry) => entry.harness === "grok");
  assert.equal(claude?.consumption.total.actual.repeats, 1);
  assert.equal(claude?.consumption.total.planned.repeats, 2);
  assert.equal(codex?.consumption.total.actual.repeats, 1);
  assert.equal(codex?.consumption.total.planned.repeats, 1);
  assert.equal(grok?.consumption.total.actual.repeats, 0);
  assert.equal(grok?.consumption.total.planned.repeats, 0);
  assert.equal(recorded.consumption.total.actual.repeats, 2);
  assert.ok(await readSnapshot(join(dir, "claude-code", "weekly", "2026-W25", "before.json")));
  assert.ok(await readSnapshot(join(dir, "codex", "weekly", "2026-W25", "after.json")));
  assert.ok(await readSnapshot(join(dir, "grok", "latest-after.json")));
});

test("resolveSnapshotDir prefers an explicit dir and otherwise sits next to the first path", async () => {
  const dir = await mkdtemp(join(tmpdir(), "metabench-snap-dir-"));
  const file = join(dir, "plan.json");
  await writeFile(file, "{}\n", "utf8");
  assert.equal(await resolveSnapshotDir(undefined, [dir]), join(dir, "snapshots"));
  assert.equal(await resolveSnapshotDir(undefined, [file]), join(dir, "snapshots"));
  assert.equal(await resolveSnapshotDir(join(dir, "custom"), [dir]), resolve(join(dir, "custom")));
});

test("mergeSnapshotResults prefers the in-memory harness result over a later pair", () => {
  const current = makeRun({ tokens_in: 9 });
  const existing = makeRun({ tokens_in: 1 });
  const merged = mergeSnapshotResults([existing], [current]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0]!.run_cost.tokens_in, 9);
});

test("harness-complete snapshot records spend before a judge exists", async () => {
  const dir = await mkdtemp(join(tmpdir(), "metabench-snap-prejudge-"));
  const resultsRoot = join(dir, "results");
  const repeatDir = join(resultsRoot, "run-1", "examples", "sha256-node", "0");
  await mkdir(repeatDir, { recursive: true });
  const artifact = makeRunArtifact({ tokens_in: 777_000, tokens_out: 11 });
  await writeFile(join(repeatDir, "run.json"), `${JSON.stringify(artifact, null, 2)}\n`, "utf8");

  const recorded = await recordHarnessConsumptionAfterRun({
    snapshotDir: join(dir, "snapshots"),
    harness: "claude-code",
    current: artifact,
    roots: [resultsRoot],
    period: "2026-W25",
    now: new Date("2026-06-17T12:00:00.000Z"),
  });
  assert.equal(recorded.harness, "claude-code");
  assert.equal(recorded.consumption.total.actual.repeats, 1);
  assert.equal(recorded.consumption.total.actual.tokens_in, 777_000);
  assert.equal(recorded.after.phase, "after");
  assert.equal(recorded.after.input.result_count, 1);
});
