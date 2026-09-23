import { test } from "node:test";
import assert from "node:assert/strict";
import type { RunSummary, StatBlock } from "../results/aggregate.js";
import type { ReportEntry } from "../results/report.js";
import { formatStat, renderConsumptionReport, renderReportSummary, renderRunSummary, renderTable, statusLabel } from "../util/cli-renderer.js";
import { consumptionUsage, emptyConsumptionTotals } from "../results/consumption.js";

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

function makeSummary(): RunSummary {
  return {
    schema: "metabench/summary/v1",
    run_id: "run-1",
    benchmark: {
      suite: "mining",
      task: "randomx",
      instruction: "swift",
      manifest_sha: "0".repeat(64),
      content_sha: "1".repeat(64),
    },
    harness: { name: "echo", version: "1.0.0", model: "m1" },
    host: { os: "linux", arch: "arm64", cpu: "test-cpu", cores: 8 },
    execution: { isolated: true },
    repeats: 3,
    scored_repeats: 3,
    correctness: {
      completion: stat(1, 0, 3),
      score: stat(0, 0, 0),
      all_passed_count: 3,
    },
    run_cost: {
      wall_clock_seconds: stat(12.34, 0, 3),
      tokens_in: stat(1000, 0, 3),
      tokens_out: stat(2000, 0, 3),
      cost_usd: stat(0.1234, 0, 3),
      computed_cost_usd: stat(0, 0, 0),
      exit_reasons: { success: 3 },
    },
  };
}

function entryFor(summary: RunSummary): ReportEntry {
  return {
    suite: summary.benchmark.suite,
    task: summary.benchmark.task,
    harness: summary.harness.name,
    model: summary.harness.model ?? "<unknown>",
    summary,
    source: "/tmp/summary.json",
  };
}

test("renderTable aligns columns without ANSI width drift", () => {
  const table = renderTable(
    [{ status: statusLabel(true, { color: false }), name: "alpha", count: 2 }],
    [
      { header: "Status", value: (row) => row.status },
      { header: "Name", value: (row) => row.name },
      { header: "Count", value: (row) => row.count, align: "right" },
    ],
    { color: false },
  );

  assert.equal(
    table,
    [
      "Status  Name   Count",
      "------  -----  -----",
      "[OK]    alpha      2",
    ].join("\n"),
  );
});

test("renderReportSummary renders CLI tables instead of markdown", () => {
  const output = renderReportSummary([entryFor(makeSummary())], "2026-01-01T00:00:00.000Z", { color: false });

  assert.match(output, /^Metabench report\n/);
  assert.match(output, /Task\s+Harness\s+Model\s+Repeats\s+Completion\s+Score\s+Cost\s+Wall/);
  assert.match(output, /mining\/randomx\s+echo\s+m1\s+3\s+100\.0%\s+-\s+\$0\.1234\s+12\.3s/);
  assert.doesNotMatch(output, /^#/m);
  assert.doesNotMatch(output, /Chart data/);
});

test("renderReportSummary renders unavailable cost as a dash, not $0", () => {
  const summary = makeSummary();
  summary.run_cost.cost_usd = stat(0, 0, 0);
  const output = renderReportSummary([entryFor(summary)], "2026-01-01T00:00:00.000Z", { color: false });
  assert.match(output, /mining\/randomx\s+echo\s+m1\s+3\s+100\.0%\s+-\s+-\s+12\.3s/);
  assert.doesNotMatch(output, /\$0\.0000/);
});

test("renderRunSummary renders unavailable tokens as dashes, not zeros", () => {
  const summary = makeSummary();
  summary.run_cost.tokens_in = stat(0, 0, 0);
  summary.run_cost.tokens_out = stat(0, 0, 0);
  const output = renderRunSummary(summary, { color: false });
  assert.match(output, /Tokens\s+- in \/ - out/);
  assert.doesNotMatch(output, /Tokens\s+0 in \/ 0 out/);
});

test("renderReportSummary surfaces comparability warnings", () => {
  const summary = makeSummary();
  summary.harness.model = undefined;
  const output = renderReportSummary([entryFor(summary)], "2026-01-01T00:00:00.000Z", { color: false });

  assert.match(output, /Comparability warnings/);
  assert.match(output, /Task\s+Warning/);
  assert.match(output, /mining\/randomx\s+model unknown for echo/);
});

test("wall clock keeps its unit on the number: 12.3s (n=1), and a bare dash when unmeasured", () => {
  const summary = makeSummary();
  summary.run_cost.wall_clock_seconds = stat(12.34, 0, 1);
  assert.match(renderRunSummary(summary, { color: false }), /Wall\s+12\.3s \(n=1\)/);
  assert.match(renderReportSummary([entryFor(summary)], "2026-01-01T00:00:00.000Z", { color: false }), /\$0\.1234\s+12\.3s \(n=1\)/);

  summary.run_cost.wall_clock_seconds = stat(0, 0, 0);
  const output = renderRunSummary(summary, { color: false });
  assert.match(output, /Wall\s+-$/m);
  assert.doesNotMatch(output, /-s\b/);
});

test("renderReportSummary warns about proxy denials, model fallback and a dead CLI", () => {
  const summary = makeSummary();
  summary.execution = { isolated: true, proxy_denied: 7, model_unrecognized: true, no_model_activity: true };
  const output = renderReportSummary([entryFor(summary)], "2026-01-01T00:00:00.000Z", { color: false });
  assert.match(output, /echo · m1: egress denied 7 request\(s\)/);
  assert.match(output, /echo · m1: the harness did not recognise the pinned model/);
  assert.match(output, /echo · m1: no repeat succeeded and no tokens reached a model/);
});

// Repeats are configurable again but default to 1, and a single draw of a
// pass/fail judge is not a point estimate. Say n=1 rather than printing a bare
// mean that reads as precise.
test("a single repeat is labelled n=1 instead of printing as a precise mean", () => {
  assert.equal(formatStat({ mean: 0.775, median: 0.775, stddev: 0, mad: 0, cv: 0, min: 0.775, max: 0.775, n: 1 }), "0.775 (n=1)");
  // No data at all stays a dash, never 0.
  assert.equal(formatStat({ mean: 0, median: 0, stddev: 0, mad: 0, cv: 0, min: 0, max: 0, n: 0 }), "-");
  // Genuine zero variance across several repeats is still reported plainly.
  assert.equal(formatStat({ mean: 1, median: 1, stddev: 0, mad: 0, cv: 0, min: 1, max: 1, n: 4 }), "1.000");
  assert.equal(formatStat({ mean: 0.5, median: 0.5, stddev: 0.25, mad: 0.25, cv: 0.5, min: 0, max: 1, n: 4 }), "0.500 +/- 0.250");
});

test("renderConsumptionReport shows dashes when planned rates are unknown", () => {
  const empty = emptyConsumptionTotals();
  const planned = { ...empty, repeats: 2 };
  const actual = { ...empty, repeats: 1, tokens_n: 1, tokens_in: 100, tokens_out: 20, computed_cost_usd_n: 1, computed_cost_usd: 0.0123 };
  const usage = consumptionUsage(planned, actual);
  const output = renderConsumptionReport(
    {
      window: "week",
      timezone: "UTC",
      planned_start: "2026-06-15T10:00:00.000Z",
      buckets: [{ key: "2026-W25", planned, actual, usage }],
      total: { planned, actual, usage },
    },
    { color: false },
  );
  assert.match(output, /^Metabench consumption\n/);
  assert.match(output, /2026-W25/);
  assert.match(output, /-\s+\$0\.0123/);
  assert.match(output, /2 \/ 1/);
  assert.match(output, /50\.0%/);
});

test("renderConsumptionReport shows since-snapshot usage against the week-open baseline", () => {
  const empty = emptyConsumptionTotals();
  const planned = { ...empty, repeats: 2 };
  const actual = { ...empty, repeats: 1 };
  const usage = consumptionUsage(planned, actual);
  const delta = {
    window: "week" as const,
    timezone: "UTC" as const,
    planned_start: "2026-06-15T10:00:00.000Z",
    buckets: [{ key: "2026-W25", planned, actual, usage }],
    total: { planned, actual, usage },
  };
  const output = renderConsumptionReport(delta, {
    color: false,
    period: "2026-W25",
    baseline: "week-open",
    snapshotBefore: "/tmp/before.json",
    snapshotAfter: "/tmp/after.json",
    calendar: delta,
  });
  assert.match(output, /Period\s+2026-W25/);
  assert.match(output, /Baseline\s+week open/);
  assert.match(output, /Since snapshot/);
  assert.match(output, /All files/);
  assert.match(output, /50\.0%/);
});

test("renderConsumptionReport names the harness when snapshots are per adapter", () => {
  const empty = emptyConsumptionTotals();
  const planned = { ...empty, repeats: 1 };
  const actual = { ...empty, repeats: 1 };
  const usage = consumptionUsage(planned, actual);
  const output = renderConsumptionReport(
    {
      window: "week",
      timezone: "UTC",
      buckets: [{ key: "2026-W25", planned, actual, usage }],
      total: { planned, actual, usage },
    },
    { color: false, harness: "codex", period: "2026-W25", baseline: "empty" },
  );
  assert.match(output, /Metabench consumption — codex/);
  assert.match(output, /Harness\s+codex/);
});
