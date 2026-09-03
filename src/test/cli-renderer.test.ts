import { test } from "node:test";
import assert from "node:assert/strict";
import type { RunSummary, StatBlock } from "../results/aggregate.js";
import type { ReportEntry } from "../results/report.js";
import { formatStat, renderReportSummary, renderRunSummary, renderTable, statusLabel } from "../util/cli-renderer.js";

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
