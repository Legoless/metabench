import { test } from "node:test";
import assert from "node:assert/strict";
import type { RunSummary, StatBlock } from "../results/aggregate.js";
import { buildReport, type ReportEntry } from "../results/report.js";
import { renderReportSummary, renderTable, statusLabel } from "../util/cli-renderer.js";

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
    execution: { docker_enabled: true, isolated: true },
    repeats: 3,
    scored_repeats: 3,
    correctness: {
      pass_rate: stat(1, 0, 3),
      completion: stat(100, 0, 3),
      score: stat(0, 0, 0),
      fixtures_passed: stat(10, 0, 3),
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
  const output = renderReportSummary(buildReport([entryFor(makeSummary())]), { color: false });

  assert.match(output, /^metabench report\n/);
  assert.match(output, /Task\s+Harness\s+Model\s+Repeats\s+Completion\s+Score\s+Cost\s+Wall/);
  assert.match(output, /mining\/randomx\s+echo\s+m1\s+3\s+100\.0%\s+-\s+\$0\.1234\s+12\.3s/);
  assert.doesNotMatch(output, /^#/m);
  assert.doesNotMatch(output, /Chart data/);
});

test("renderReportSummary surfaces comparability warnings", () => {
  const summary = makeSummary();
  summary.harness.model = undefined;
  const output = renderReportSummary(buildReport([entryFor(summary)]), { color: false });

  assert.match(output, /Comparability warnings/);
  assert.match(output, /Task\s+Warning/);
  assert.match(output, /mining\/randomx\s+model unknown for echo/);
});
