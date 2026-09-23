import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunResult } from "../results/schema.js";
import {
  buildConsumptionPlan,
  parseConsumptionPlan,
  parsePlanStart,
  readPlan,
  writePlan,
} from "../results/plan.js";

interface RunOverrides {
  harness?: string;
  model?: string;
  suite?: string;
  task?: string;
  tokens_in?: number;
  tokens_out?: number;
  wall_clock_seconds?: number;
  cost_usd?: number;
  cost_usd_available?: boolean;
  usage_complete?: boolean;
  exit_reason?: string;
}

function makeRun(overrides: RunOverrides = {}): RunResult {
  return {
    schema: "metabench/result/v1",
    run_id: "run-1",
    repeat_index: 0,
    timestamp: "2026-06-15T10:00:00.000Z",
    metabench: { version: "0.1.0" },
    host: { os: "linux", arch: "arm64", cpu: "test", cores: 8 },
    benchmark: {
      suite: overrides.suite ?? "examples",
      task: overrides.task ?? "sha256-node",
      instruction: "default",
      manifest_sha: "0".repeat(64),
      content_sha: "1".repeat(64),
    },
    harness: { name: overrides.harness ?? "claude-code", version: "1.0.0", model: overrides.model ?? "claude-opus-5" },
    execution: { isolated: true },
    run_cost: {
      wall_clock_seconds: overrides.wall_clock_seconds ?? 100,
      adapter_reported_wall_clock_seconds: 90,
      tokens_in: overrides.tokens_in ?? 1000,
      tokens_out: overrides.tokens_out ?? 200,
      cache_read_tokens: 0,
      cache_creation_tokens: 0,
      cost_usd: overrides.cost_usd ?? 0.5,
      ...(overrides.cost_usd_available === false ? { cost_usd_available: false } : {}),
      ...(overrides.usage_complete === false ? { usage_complete: false } : {}),
      exit_reason: overrides.exit_reason ?? "success",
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

test("parsePlanStart normalizes valid ISO timestamps and rejects junk", () => {
  assert.equal(parsePlanStart("2026-06-15T10:00:00Z"), "2026-06-15T10:00:00.000Z");
  assert.equal(parsePlanStart("not-a-date"), undefined);
  assert.equal(parsePlanStart("   "), undefined);
});

test("parsePlanStart reads a zone-less time as UTC, not host local time", () => {
  const saved = process.env.TZ;
  try {
    for (const tz of ["America/Los_Angeles", "Europe/Ljubljana"]) {
      process.env.TZ = tz;
      assert.equal(parsePlanStart("2026-06-15T09:00"), "2026-06-15T09:00:00.000Z", tz);
      assert.equal(parsePlanStart("2026-06-15T09:00:30.5"), "2026-06-15T09:00:30.500Z", tz);
      // An explicit offset is still honored.
      assert.equal(parsePlanStart("2026-06-15T09:00+02:00"), "2026-06-15T07:00:00.000Z", tz);
    }
  } finally {
    if (saved === undefined) delete process.env.TZ;
    else process.env.TZ = saved;
  }
});

test("buildConsumptionPlan attaches historical per-repeat means and leaves unknown rates unavailable", () => {
  const plan = buildConsumptionPlan({
    cells: [
      { harness: "claude-code", benchmark: "examples/sha256-node", model: "claude-opus-5", repeats: 2 },
      { harness: "codex", benchmark: "examples/sha256-node", model: "gpt-5.4", repeats: 1 },
    ],
    history: [
      makeRun({ tokens_in: 1000, tokens_out: 200, wall_clock_seconds: 80, cost_usd: 0.4 }),
      makeRun({ tokens_in: 3000, tokens_out: 400, wall_clock_seconds: 120, cost_usd: 0.8 }),
      makeRun({ exit_reason: "infra_error", tokens_in: 0, tokens_out: 0, wall_clock_seconds: 0, cost_usd: 0 }),
    ],
    plannedStart: "2026-06-15T10:00:00Z",
    now: new Date("2026-06-15T09:00:00.000Z"),
  });

  assert.equal(plan.schema, "metabench/plan/v1");
  assert.equal(plan.timezone, "UTC");
  assert.equal(plan.planned_start, "2026-06-15T10:00:00.000Z");
  assert.equal(plan.cells[0]!.rate_source, "history");
  assert.equal(plan.cells[0]!.rate?.tokens_in, 2000);
  assert.equal(plan.cells[0]!.rate?.tokens_out, 300);
  assert.equal(plan.cells[0]!.rate?.wall_clock_seconds, 100);
  assert.ok(Math.abs((plan.cells[0]!.rate?.cost_usd ?? 0) - 0.6) < 1e-12);
  assert.equal(plan.cells[1]!.rate_source, "none");
  assert.equal(plan.cells[1]!.rate, undefined);
});

test("historical rates ignore incomplete usage for tokens and unavailable USD", () => {
  const plan = buildConsumptionPlan({
    cells: [{ harness: "claude-code", benchmark: "examples/sha256-node", model: "claude-opus-5", repeats: 1 }],
    history: [
      makeRun({ tokens_in: 1000, tokens_out: 100, usage_complete: false, cost_usd_available: false, cost_usd: 0, wall_clock_seconds: 50 }),
      makeRun({ tokens_in: 4000, tokens_out: 400, wall_clock_seconds: 150, cost_usd: 1 }),
    ],
    plannedStart: "2026-06-15T10:00:00.000Z",
    now: new Date("2026-06-15T10:00:00.000Z"),
  });

  assert.equal(plan.cells[0]!.rate?.tokens_in, 4000);
  assert.equal(plan.cells[0]!.rate?.wall_clock_seconds, 100);
  assert.equal(plan.cells[0]!.rate?.cost_usd, 1);
});

test("parseConsumptionPlan rejects a non-UTC timezone or a bad cell", () => {
  const valid = buildConsumptionPlan({
    cells: [{ harness: "echo", benchmark: "examples/sha256-node", repeats: 1 }],
    plannedStart: "2026-01-01T00:00:00.000Z",
    now: new Date("2026-01-01T00:00:00.000Z"),
  });
  assert.ok(parseConsumptionPlan(valid));
  assert.equal(parseConsumptionPlan({ ...valid, timezone: "Europe/Ljubljana" }), undefined);
  assert.equal(parseConsumptionPlan({ ...valid, cells: [{ harness: "echo", benchmark: "x", repeats: 0, rate_source: "none" }] }), undefined);
});

test("writePlan / readPlan round-trip", async () => {
  const dir = await mkdtemp(join(tmpdir(), "metabench-plan-"));
  const plan = buildConsumptionPlan({
    cells: [{ harness: "echo", benchmark: "examples/sha256-node", repeats: 1 }],
    plannedStart: "2026-01-01T00:00:00.000Z",
    now: new Date("2026-01-01T00:00:00.000Z"),
  });
  await writePlan(dir, plan);
  const raw = JSON.parse(await readFile(join(dir, "plan.json"), "utf8"));
  assert.equal(raw.schema, "metabench/plan/v1");
  const loaded = await readPlan(join(dir, "plan.json"));
  assert.deepEqual(loaded, plan);
});
