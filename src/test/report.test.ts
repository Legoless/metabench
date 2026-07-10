import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadReportSources, loadSummaries, buildReport, deriveEntries, renderViewerHtml } from "../results/report.js";
import type { RunSummary, StatBlock } from "../results/aggregate.js";
import { BUILTIN_PRICES } from "../results/pricing.js";
import type { RunResult } from "../results/schema.js";

function stat(mean: number, stddev = 0, n = 1): StatBlock {
  return {
    mean,
    median: mean,
    stddev,
    mad: 0,
    cv: mean !== 0 ? stddev / Math.abs(mean) : 0,
    min: mean,
    max: mean,
    n,
  };
}

interface SummaryOpts {
  suite?: string;
  task?: string;
  harness?: string;
  model?: string;
  repeats?: number;
  completion?: StatBlock;
  score?: StatBlock;
  scoreLabel?: string;
  costUsd?: StatBlock;
  computedCostUsd?: StatBlock;
  wallClockSeconds?: StatBlock;
}

interface RunOpts {
  repeatIndex?: number;
  completion?: number;
  costUsd?: number;
  suite?: string;
  task?: string;
  harness?: string;
  model?: string;
  score?: number;
  scoreLabel?: string;
}

// Fully-typed fixture so this test breaks loudly if RunSummary's shape drifts
// from what report.ts reads.
function makeSummary(opts: SummaryOpts = {}): RunSummary {
  return {
    schema: "metabench/summary/v1",
    run_id: "run-1",
    benchmark: {
      suite: opts.suite ?? "mining",
      task: opts.task ?? "randomx",
      instruction: "swift",
      manifest_sha: "0".repeat(64),
      content_sha: "1".repeat(64),
    },
    harness: { name: opts.harness ?? "echo", version: "1.0.0", model: opts.model },
    host: { os: "linux", arch: "arm64", cpu: "test-cpu", cores: 8 },
    execution: { isolated: true },
    repeats: opts.repeats ?? 3,
    scored_repeats: opts.repeats ?? 3,
    correctness: {
      completion: opts.completion ?? stat(1, 0, 3),
      score: opts.score ?? stat(0, 0, 0),
      ...(opts.scoreLabel ? { score_label: opts.scoreLabel } : {}),
      all_passed_count: 3,
    },
    run_cost: {
      wall_clock_seconds: opts.wallClockSeconds ?? stat(12.34, 0, 3),
      tokens_in: stat(1000, 0, 3),
      tokens_out: stat(2000, 0, 3),
      cost_usd: opts.costUsd ?? stat(0.1234, 0, 3),
      computed_cost_usd: opts.computedCostUsd ?? stat(0, 0, 0),
      exit_reasons: { success: 3 },
    },
  };
}

function makeRun(opts: RunOpts = {}): RunResult {
  const completion = opts.completion ?? 1;
  return {
    schema: "metabench/result/v1",
    run_id: "run-raw",
    repeat_index: opts.repeatIndex ?? 0,
    timestamp: "2026-01-01T00:00:00.000Z",
    metabench: { version: "0.1.0" },
    host: { os: "linux", arch: "arm64", cpu: "test-cpu", cores: 8 },
    benchmark: {
      suite: opts.suite ?? "mining",
      task: opts.task ?? "randomx",
      instruction: "swift",
      manifest_sha: "0".repeat(64),
      content_sha: "1".repeat(64),
    },
    harness: { name: opts.harness ?? "echo", version: "1.0.0", model: opts.model ?? "raw-model" },
    execution: { isolated: true },
    run_cost: {
      wall_clock_seconds: 10,
      adapter_reported_wall_clock_seconds: 10,
      tokens_in: 100,
      tokens_out: 50,
      cache_read_tokens: 0,
      cache_creation_tokens: 0,
      cost_usd: opts.costUsd ?? 0.1,
      usage_source: "harness_reported",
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
    correctness: {
      completion,
      ...(typeof opts.score === "number" ? { score: opts.score } : {}),
      ...(opts.scoreLabel ? { score_label: opts.scoreLabel } : {}),
      missing_required_files: [],
    },
    artifacts: { test_raw: "test-result.json" },
  };
}

async function writeSummary(dir: string, summary: unknown): Promise<string> {
  await mkdir(dir, { recursive: true });
  const path = join(dir, "summary.json");
  await writeFile(path, JSON.stringify(summary, null, 2), "utf8");
  return path;
}

async function writeRun(dir: string, run: unknown): Promise<string> {
  await mkdir(dir, { recursive: true });
  const path = join(dir, "judge.json");
  await writeFile(path, JSON.stringify(run, null, 2), "utf8");
  return path;
}

test("loadReportSources joins the sibling run.json onto the judge record's run_cost", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-report-"));
  const run = makeRun();
  run.run_cost.exit_reason = "agent_error"; // judge-run outcome must survive the join
  await writeRun(join(root, "0"), run);
  await writeFile(
    join(root, "0", "run.json"),
    JSON.stringify({
      wall_clock_seconds: 41.2,
      adapter_reported_wall_clock_seconds: 40.9,
      tokens_in: 999,
      tokens_out: 111,
      cache_read_tokens: 5,
      cache_creation_tokens: 6,
      cost_usd: 0.25,
      models: [
        {
          model: "gpt-5.5",
          tokens_in: 999,
          tokens_out: 111,
          cache_read_tokens: 5,
          cache_creation_tokens: 6,
          cost_usd: 0.25,
        },
      ],
      usage_source: "run_report",
      exit_reason: "success",
    }),
    "utf8",
  );

  const results = await loadReportSources([root]);
  assert.equal(results.length, 1);
  const cost = results[0]!.run_cost;
  // Usage fields come from the harness-run record...
  assert.equal(cost.tokens_in, 999);
  assert.equal(cost.cost_usd, 0.25);
  assert.equal(cost.usage_source, "run_report");
  assert.equal(cost.models?.[0]?.model, "gpt-5.5");
  // ...but exit_reason stays the judge-run result's.
  assert.equal(cost.exit_reason, "agent_error");
});

test("loadReportSources keeps the embedded run_cost when run.json is missing or corrupt", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-report-"));
  await writeRun(join(root, "0"), makeRun({ repeatIndex: 0 }));
  await writeRun(join(root, "1"), makeRun({ repeatIndex: 1 }));
  await writeFile(join(root, "1", "run.json"), "not json", "utf8");

  const results = await loadReportSources([root]);
  assert.equal(results.length, 2);
  for (const r of results) {
    assert.equal(r.run_cost.tokens_in, 100, "embedded run_cost must survive a missing/corrupt run.json");
  }
});

test("loadReportSources still reads pre-rename result.json and joins its usage.json", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-report-"));
  const dir = join(root, "0");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "result.json"), JSON.stringify(makeRun()), "utf8");
  await writeFile(
    join(dir, "usage.json"),
    JSON.stringify({
      wall_clock_seconds: 1,
      adapter_reported_wall_clock_seconds: 1,
      tokens_in: 777,
      tokens_out: 42,
      cache_read_tokens: 0,
      cache_creation_tokens: 0,
      cost_usd: 0.5,
      usage_source: "harness_reported",
      exit_reason: "success",
    }),
    "utf8",
  );

  const results = await loadReportSources([root]);
  assert.equal(results.length, 1);
  assert.equal(results[0]!.run_cost.tokens_in, 777, "legacy usage.json must still join");
});

// (a) Direct file path. On the pre-fix code the readdir(file) ENOTDIR was
// swallowed and direct-file arguments produced zero entries.
test("loadSummaries with a direct path to a summary.json returns one entry", async () => {
  const dir = await mkdtemp(join(tmpdir(), "metabench-report-"));
  const path = await writeSummary(join(dir, "run-1"), makeSummary({ model: "opus" }));

  const entries = await loadSummaries([path]);
  assert.equal(entries.length, 1, "a direct summary.json path must load exactly one entry (ENOTDIR regression)");
  const e = entries[0]!;
  assert.equal(e.suite, "mining");
  assert.equal(e.task, "randomx");
  assert.equal(e.harness, "echo");
  assert.equal(e.model, "opus");
  assert.equal(e.source, path);
  assert.equal(e.summary.schema, "metabench/summary/v1");
});

// (b) Recursive directory walk.
test("loadSummaries walks a directory tree and finds nested summary.json files", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-report-"));
  await writeSummary(join(root, "a", "deep", "run-1"), makeSummary({ task: "randomx", model: "m1" }));
  await writeSummary(join(root, "b"), makeSummary({ task: "cn1", harness: "claude-code" }));
  // A valid summary in a file NOT named summary.json must be ignored by the walk.
  await writeFile(join(root, "notes.json"), JSON.stringify(makeSummary()), "utf8");

  const entries = await loadSummaries([root]);
  assert.equal(entries.length, 2);
  assert.deepEqual(entries.map((e) => e.task).sort(), ["cn1", "randomx"]);

  const cn1 = entries.find((e) => e.task === "cn1")!;
  assert.equal(cn1.harness, "claude-code");
  assert.equal(cn1.model, "<unknown>", "missing harness.model must fall back to <unknown>");

  // A nonexistent root yields no entries and does not throw.
  assert.deepEqual(await loadSummaries([join(root, "does-not-exist")]), []);
});

test("loadReportSources reads raw results out of a direct report.json file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "metabench-report-"));
  const report = buildReport([
    makeRun({ task: "randomx", model: "m1" }),
    makeRun({ task: "cn1", harness: "codex", model: "gpt-5" }),
  ]);
  const path = join(dir, "report.json");
  await writeFile(path, JSON.stringify(report, null, 2), "utf8");

  const results = await loadReportSources([path]);
  assert.equal(results.length, 2);
  const entries = deriveEntries(results);
  assert.deepEqual(entries.map((e) => `${e.harness}/${e.model}/${e.task}`).sort(), [
    "codex/gpt-5/cn1",
    "echo/m1/randomx",
  ]);
});

test("loadReportSources returns raw repeats that deriveEntries groups into a report entry", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-report-"));
  await writeRun(join(root, "run", "0"), makeRun({ repeatIndex: 0, completion: 0.5, costUsd: 0.2 }));
  await writeRun(join(root, "run", "1"), makeRun({ repeatIndex: 1, completion: 1, costUsd: 0.4 }));

  const results = await loadReportSources([root]);
  assert.equal(results.length, 2, "both raw repeats are returned, not pre-aggregated");
  const entries = deriveEntries(results);
  assert.equal(entries.length, 1);
  assert.equal(entries[0]!.summary.repeats, 2);
  assert.equal(entries[0]!.summary.correctness.completion.mean, 0.75);
  assert.ok(Math.abs(entries[0]!.summary.run_cost.cost_usd.mean - 0.3) < 1e-12);
});

test("loadReportSources reads raw judge.json and ignores pre-aggregated summary.json", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-report-"));
  await writeSummary(join(root, "leaf"), makeSummary({ model: "summary-model", repeats: 3 }));
  await writeRun(join(root, "leaf", "0"), makeRun({ model: "raw-model" }));

  const results = await loadReportSources([root]);
  assert.equal(results.length, 1, "summaries cannot yield raw repeats, so only the raw result is read");
  assert.equal(results[0]!.schema, "metabench/result/v1");
  assert.equal(results[0]!.harness.model, "raw-model");
});

// (c) Wrong schema tag.
test("loadSummaries silently skips summaries with a wrong schema tag", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-report-"));
  const wrongPath = await writeSummary(join(root, "wrong"), {
    ...makeSummary(),
    schema: "metabench/summary/v0",
  });
  const okPath = await writeSummary(join(root, "ok"), makeSummary({ model: "m1" }));

  const entries = await loadSummaries([root]);
  assert.equal(entries.length, 1);
  assert.equal(entries[0]!.source, okPath);

  // Also skipped when addressed directly by path.
  assert.deepEqual(await loadSummaries([wrongPath]), []);
});

// (d) Malformed JSON.
test("loadSummaries skips malformed JSON without throwing", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-report-"));
  const badDir = join(root, "bad");
  await mkdir(badDir, { recursive: true });
  const badPath = join(badDir, "summary.json");
  await writeFile(badPath, "{ this is not json", "utf8");
  const okPath = await writeSummary(join(root, "ok"), makeSummary());

  const entries = await loadSummaries([root]);
  assert.equal(entries.length, 1);
  assert.equal(entries[0]!.source, okPath);

  // Direct path to the malformed file must also not throw.
  assert.deepEqual(await loadSummaries([badPath]), []);
});

test("renderViewerHtml returns a static viewer that loads report.json client-side", () => {
  const html = renderViewerHtml();

  assert.ok(html.startsWith("<!doctype html>"), "viewer must start with <!doctype html>");
  assert.ok(html.includes("--signal:#cdf24a"), "viewer should reuse the landing page visual tokens");
  assert.ok(html.includes("<script>"), "viewer must contain an inline script");
  assert.ok(html.includes("fetch("), "viewer script must use fetch to load JSON");
  assert.ok(html.includes('id="report-body"'), "viewer must have a report-body container");
  assert.ok(html.includes('id="empty-state"'), "viewer must have an empty-state drop zone");
  assert.ok(html.includes("chart-grid"), "viewer must render visual chart panels");
  assert.ok(html.includes("renderScatterChart"), "viewer script must render SVG scatter charts");
  assert.ok(html.includes("chart-label-pill"), "viewer scatter charts must render harness label pills");
  assert.ok(html.includes("chartHarnessLabel"), "viewer scatter charts must label points by harness");
  assert.ok(html.includes("Cost vs completion"), "viewer must include the cost vs completion chart");
  assert.ok(html.includes("Cost vs score"), "viewer must include the cost vs score chart");
  assert.ok(html.includes('type="file"'), "viewer must have a file picker");
  assert.ok(html.includes('multiple'), "file picker must support multiple files");
  assert.ok(html.includes('drop-zone'), "viewer must have a drag-drop zone");
  assert.ok(html.includes("getAll('src')"), "viewer must support ?src= URL params for loading reports");
  assert.ok(html.includes("loadFromUrl('report.json')"), "viewer must auto-fetch ./report.json");
  assert.ok(html.includes("loadedReports.push"), "viewer must accumulate loaded reports");
  assert.ok(html.includes("mergeReports"), "viewer must merge multiple reports");
  assert.ok(!html.includes("mining/randomx"), "viewer must not contain baked task names");
  assert.ok(!html.includes("echo . m1"), "viewer must not contain baked harness labels");
  assert.ok(!html.includes("77.500"), "viewer must not contain baked score values");
  assert.ok(!html.includes("codex . gpt-5"), "viewer must not contain baked harness/model labels");
});

test("buildReport wraps raw results without deriving aggregates, cost, or charts", () => {
  const run = makeRun({
    suite: "kingdomslashers",
    task: "pathways",
    model: "gpt-5",
    completion: 0.82,
    score: 77.5,
    scoreLabel: "geometry",
  });
  const report = buildReport([run]);

  assert.ok(!("charts" in report), "report.json must not embed charts");
  assert.ok(!("entries" in report), "report.json must not embed derived summaries");
  assert.equal(report.results.length, 1);
  assert.equal(report.results[0]!.correctness.completion, 0.82);
  // Deriving from the raw results reconstructs the aggregate + priced cost.
  const entries = deriveEntries([run], BUILTIN_PRICES);
  assert.equal(entries.length, 1);
  const c = entries[0]!.summary.correctness;
  assert.equal(c.completion.mean, 0.82);
  assert.equal(c.score.mean, 77.5);
  assert.equal(c.score_label, "geometry");
  // gpt-5 is priced, so computed_cost_usd is derived from the raw tokens.
  assert.ok(entries[0]!.summary.run_cost.computed_cost_usd.n > 0, "priced model yields a derived cost");
});
