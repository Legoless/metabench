import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadReportSources, loadSummaries, buildReport, renderViewerHtml, renderMarkdown } from "../results/report.js";
import type { ReportEntry } from "../results/report.js";
import type { RunSummary, StatBlock } from "../results/aggregate.js";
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
  passRate?: StatBlock;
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
      pass_rate: opts.passRate ?? stat(1, 0, 3),
      completion: opts.completion ?? stat(100, 0, 3),
      score: opts.score ?? stat(0, 0, 0),
      ...(opts.scoreLabel ? { score_label: opts.scoreLabel } : {}),
      fixtures_passed: stat(10, 0, 3),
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
  const completion = opts.completion ?? 100;
  const fixturesPassed = Math.round(completion / 10);
  return {
    schema: "metabench/result/v1",
    run_id: "run-raw",
    repeat_index: opts.repeatIndex ?? 0,
    timestamp: "2026-01-01T00:00:00.000Z",
    metabench: { version: "0.1.0" },
    host: { os: "linux", arch: "arm64", cpu: "test-cpu", cores: 8 },
    benchmark: {
      suite: "mining",
      task: "randomx",
      instruction: "swift",
      manifest_sha: "0".repeat(64),
      content_sha: "1".repeat(64),
    },
    harness: { name: "echo", version: "1.0.0", model: "raw-model" },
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
      fixtures_total: 10,
      fixtures_passed: fixturesPassed,
      fixtures_failed: 10 - fixturesPassed,
      pass_rate: completion / 100,
      completion,
      missing_required_files: [],
      failures: [],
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
  const path = join(dir, "result.json");
  await writeFile(path, JSON.stringify(run, null, 2), "utf8");
  return path;
}

function entryFor(summary: RunSummary, source = "<in-memory>"): ReportEntry {
  return {
    suite: summary.benchmark.suite,
    task: summary.benchmark.task,
    harness: summary.harness.name,
    model: summary.harness.model ?? "<unknown>",
    summary,
    source,
  };
}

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

test("loadReportSources accepts a direct report.json file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "metabench-report-"));
  const report = buildReport([
    entryFor(makeSummary({ task: "randomx", model: "m1" })),
    entryFor(makeSummary({ task: "cn1", harness: "codex", model: "gpt-5" })),
  ]);
  const path = join(dir, "report.json");
  await writeFile(path, JSON.stringify(report, null, 2), "utf8");

  const entries = await loadReportSources([path]);
  assert.equal(entries.length, 2);
  assert.deepEqual(entries.map((e) => `${e.harness}/${e.model}/${e.task}`).sort(), [
    "codex/gpt-5/cn1",
    "echo/m1/randomx",
  ]);
});

test("loadReportSources groups raw result.json repeats into a report entry", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-report-"));
  const firstPath = await writeRun(join(root, "run", "0"), makeRun({ repeatIndex: 0, completion: 50, costUsd: 0.2 }));
  const secondPath = await writeRun(join(root, "run", "1"), makeRun({ repeatIndex: 1, completion: 100, costUsd: 0.4 }));

  const entries = await loadReportSources([root]);
  assert.equal(entries.length, 1);
  assert.equal(entries[0]!.summary.repeats, 2);
  assert.equal(entries[0]!.summary.correctness.completion.mean, 75);
  assert.ok(Math.abs(entries[0]!.summary.run_cost.cost_usd.mean - 0.3) < 1e-12);
  assert.ok([firstPath, secondPath].includes(entries[0]!.source));
});

test("loadReportSources prefers summary.json over nested raw result.json files", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-report-"));
  await writeSummary(join(root, "leaf"), makeSummary({ model: "summary-model", repeats: 3 }));
  await writeRun(join(root, "leaf", "0"), makeRun());

  const entries = await loadReportSources([root]);
  assert.equal(entries.length, 1);
  assert.equal(entries[0]!.model, "summary-model");
  assert.equal(entries[0]!.summary.repeats, 3);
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

// (e) renderMarkdown: one row per entry, grouped by task; empty report message.
test("renderMarkdown renders one table row per entry, grouped and sorted", () => {
  const a = entryFor(makeSummary({ model: "m1" }));
  const b = entryFor(makeSummary({ harness: "zeta", model: "m2", repeats: 2 }));
  const c = entryFor(makeSummary({ suite: "coingen", task: "cn1", model: "m3" }));

  const report = buildReport([b, c, a]); // deliberately unsorted input
  assert.equal(report.schema, "metabench/report/v1");
  assert.equal(report.entries.length, 3);
  assert.equal(report.charts.cost_vs_completion.length, 3);
  assert.equal(report.charts.cost_vs_score.length, 0);

  const md = renderMarkdown(report);
  assert.ok(md.includes(`Generated: ${report.generated_at}`));
  assert.ok(md.includes("3 summaries across 2 task(s)."));
  assert.ok(md.includes("## Chart data"));
  assert.ok(md.includes("### Cost vs completion"));
  assert.ok(md.includes("### Cost vs score"));
  assert.ok(md.includes("## coingen/cn1"));
  assert.ok(md.includes("## mining/randomx"));
  assert.ok(md.indexOf("## coingen/cn1") < md.indexOf("## mining/randomx"), "task sections must be sorted");

  // Exactly one data row per entry (exclude header and separator rows).
  const taskTables = md.slice(md.indexOf("## coingen/cn1"));
  const dataRows = taskTables
    .split("\n")
    .filter((l) => l.startsWith("|") && !l.startsWith("|---") && !l.includes("Harness · Model"));
  assert.equal(dataRows.length, 3, `expected 3 data rows, got:\n${md}`);

  // Rows within a task are sorted by harness/model.
  const miningSection = md.slice(md.indexOf("## mining/randomx"));
  const echoIdx = miningSection.indexOf("| echo · m1 |");
  const zetaIdx = miningSection.indexOf("| zeta · m2 |");
  assert.notEqual(echoIdx, -1, "echo · m1 row must be present");
  assert.notEqual(zetaIdx, -1, "zeta · m2 row must be present");
  assert.ok(echoIdx < zetaIdx, "rows must be sorted by harness/model");
});

test("renderMarkdown with no entries renders the no-summaries message", () => {
  const md = renderMarkdown(buildReport([]));
  assert.equal(md, "# Metabench report\n\nNo summaries found.\n");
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

// (f) fmt behavior, observed through renderMarkdown.
test("fmt via renderMarkdown: stddev 0 renders the bare mean with no ±", () => {
  const summary = makeSummary({
    model: "m1",
    completion: stat(95, 0, 3),
    score: stat(77.5, 0, 3),
    costUsd: stat(0.1234, 0, 3),
    wallClockSeconds: stat(12.34, 0, 3),
  });
  const md = renderMarkdown(buildReport([entryFor(summary)]));
  assert.ok(
    md.includes("| echo · m1 | 3 | 95.0 | 77.500 | 0.1234 | 12.3 |"),
    `expected bare-mean row in:\n${md}`,
  );
  assert.ok(!md.includes("±"), "stddev 0 must not render ±");
});

test("fmt via renderMarkdown: nonzero stddev renders mean ± stddev; n=0 renders —; n=1 renders bare mean", () => {
  const summary = makeSummary({
    model: "m1",
    completion: { mean: 0, median: 0, stddev: 0, mad: 0, cv: 0, min: 0, max: 0, n: 0 }, // n=0 → em dash
    score: { mean: 2.08, median: 2.08, stddev: 0.5, mad: 0, cv: 0, min: 1.5, max: 2.6, n: 3 }, // ± rendered
    costUsd: stat(0.1234, 0, 3),
    wallClockSeconds: stat(12.34, 0, 3),
  });
  const md = renderMarkdown(buildReport([entryFor(summary)]));
  assert.ok(
    md.includes("| echo · m1 | 3 | — | 2.080 ± 0.500 | 0.1234 | 12.3 |"),
    `expected n=0/±/n=1 row in:\n${md}`,
  );
});

test("buildReport exposes chart points for completion and explicit scores", () => {
  const summary = makeSummary({
    suite: "kingdomslashers",
    task: "pathways",
    model: "m1",
    passRate: stat(0.82, 0, 2),
    completion: stat(82, 0, 2),
    score: stat(77.5, 0, 2),
    scoreLabel: "geometry",
    costUsd: stat(0.25, 0, 2),
  });
  const report = buildReport([entryFor(summary, "/tmp/summary.json")]);

  assert.deepEqual(report.charts.cost_vs_completion, [
    {
      suite: "kingdomslashers",
      task: "pathways",
      harness: "echo",
      model: "m1",
      cost_usd: 0.25,
      completion: 82,
      score: 77.5,
      score_label: "geometry",
      source: "/tmp/summary.json",
    },
  ]);
  assert.deepEqual(report.charts.cost_vs_score, report.charts.cost_vs_completion);

  const md = renderMarkdown(report);
  assert.ok(md.includes("| kingdomslashers/pathways | echo · m1 | 0.2500 | 82.0 |"));
  assert.ok(md.includes("| kingdomslashers/pathways | echo · m1 | 0.2500 | 77.500 | geometry |"));
});
