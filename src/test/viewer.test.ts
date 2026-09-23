import { test } from "node:test";
import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import { buildReport, renderViewerHtml } from "../results/viewer.js";

test("embedded mode injects the embedded-config marker; standalone does not", () => {
  const report = buildReport([]);
  const standalone = renderViewerHtml(report, { asOf: "", rules: [] });
  const embedded = renderViewerHtml(report, { asOf: "", rules: [] }, { embedded: true });
  assert.ok(!standalone.includes('id="embedded-config"'), "standalone must not inject the embedded-config tag");
  assert.ok(embedded.includes('id="embedded-config"'), "embedded must inject the embedded-config tag");
  assert.ok(embedded.includes('{"embedded":true}'), "embedded config payload present");
});

test("viewer script guards the Add more / Clear controls behind the EMBEDDED flag", () => {
  const html = renderViewerHtml(buildReport([]), { asOf: "", rules: [] }, { embedded: true });
  assert.ok(html.includes("var EMBEDDED="), "EMBEDDED flag is defined in the client script");
  assert.ok(html.includes("if(!EMBEDDED){"), "the Add more / Clear controls are guarded by EMBEDDED");
});

test("viewer formats report timestamps for display", () => {
  const html = renderViewerHtml(buildReport([]), { asOf: "", rules: [] });
  assert.ok(html.includes("function fmtDate("), "viewer defines a display-date formatter");
  assert.ok(html.includes("textContent=fmtDate(generatedAt)"), "generated timestamp uses the formatter");
  assert.ok(html.includes("fmtDate(loadedReports[i].generated_at)"), "standalone report chips use the formatter");
});

test("viewer prices flat totals when a model breakdown is partial", () => {
  const html = renderViewerHtml(buildReport([]), { asOf: "", rules: [] });
  const start = html.indexOf("function normalizeModelId(");
  const end = html.indexOf("\n  function modelSummaryFor(", start);
  assert.ok(start >= 0 && end > start);
  const run = {
    harness: { model: "test-model" },
    run_cost: {
      tokens_in: 1_000,
      tokens_out: 500,
      cache_read_tokens: 0,
      cache_creation_tokens: 0,
      models: [
        {
          model: "big-model",
          tokens_in: 100,
          tokens_out: 50,
          cache_read_tokens: 0,
          cache_creation_tokens: 0,
        },
      ],
    },
  };
  const cost = runInNewContext(`${html.slice(start, end)}\ncomputedRepeatCost(run);`, {
    run,
    PRICES: {
      rules: [
        { match: "big-model", price: { input: 10, output: 20 } },
        { match: "test-model", price: { input: 4, output: 8 } },
      ],
    },
  });
  assert.ok(Math.abs(cost - 0.008) < 1e-12);
});

test("viewer excludes incomplete tokens while preserving independently available raw cost", () => {
  const html = renderViewerHtml(buildReport([]), { asOf: "", rules: [] });
  const start = html.indexOf("function normalizeModelId(");
  const end = html.indexOf("\n  function deriveEntries(", start);
  assert.ok(start >= 0 && end > start);
  const runs = [{
    run_id: "run-1",
    benchmark: { suite: "test", task: "task", instruction: "default", content_sha: "sha" },
    harness: { name: "custom", model: "test-model" },
    host: {},
    execution: { isolated: true },
    run_cost: {
      wall_clock_seconds: 1,
      tokens_in: 0,
      tokens_out: 0,
      cache_read_tokens: 0,
      cache_creation_tokens: 0,
      cost_usd: 0.25,
      usage_complete: false,
      exit_reason: "success",
    },
    correctness: { completion: 1 },
    agent_claim: { errors: [] },
  }];
  const summary = runInNewContext(`${html.slice(start, end)}\nsummarizeGroup(runs);`, {
    runs,
    PRICES: { rules: [{ match: "test-model", price: { input: 4, output: 8 } }] },
  }) as {
    correctness: { completion: { n: number } };
    run_cost: {
      wall_clock_seconds: { n: number };
      tokens_in: { n: number };
      cost_usd: { n: number; mean: number };
      computed_cost_usd: { n: number };
      models?: unknown[];
    };
  };
  assert.equal(summary.correctness.completion.n, 1);
  assert.equal(summary.run_cost.wall_clock_seconds.n, 1);
  assert.equal(summary.run_cost.tokens_in.n, 0);
  assert.equal(summary.run_cost.cost_usd.n, 1);
  assert.equal(summary.run_cost.cost_usd.mean, 0.25);
  assert.equal(summary.run_cost.computed_cost_usd.n, 0);
  assert.equal(summary.run_cost.models, undefined);
});

test("viewer omits unknown per-model raw dollars without losing computed cost", () => {
  const html = renderViewerHtml(buildReport([]), { asOf: "", rules: [] });
  const start = html.indexOf("function normalizeModelId(");
  const end = html.indexOf("\n  function deriveEntries(", start);
  assert.ok(start >= 0 && end > start);
  const baseRun = {
    run_id: "run-1",
    benchmark: { suite: "test", task: "task", instruction: "default", content_sha: "sha" },
    harness: { name: "codex", model: "test-model" },
    host: {},
    execution: { isolated: true },
    run_cost: {
      wall_clock_seconds: 1,
      tokens_in: 1_000,
      tokens_out: 500,
      cache_read_tokens: 100,
      cache_creation_tokens: 10,
      cost_usd: 0.1,
      exit_reason: "success",
    },
    correctness: { completion: 1 },
    agent_claim: { errors: [] },
  };
  const runs = [
    baseRun,
    {
      ...baseRun,
      run_cost: {
        ...baseRun.run_cost,
        cache_read_tokens: 300,
        cache_creation_tokens: 30,
        cost_usd: 0,
        cost_usd_available: false,
      },
    },
  ];
  const summary = runInNewContext(`${html.slice(start, end)}\nsummarizeGroup(runs);`, {
    runs,
    PRICES: { rules: [{ match: "test-model", price: { input: 4, output: 8 } }] },
  }) as {
    run_cost: {
      models: Array<{
        cache_read_tokens: number;
        cache_creation_tokens: number;
        cost_usd?: number;
        computed_cost_usd?: number;
      }>;
    };
  };
  assert.equal(summary.run_cost.models[0]!.cost_usd, undefined);
  assert.equal(summary.run_cost.models[0]!.cache_read_tokens, 200);
  assert.equal(summary.run_cost.models[0]!.cache_creation_tokens, 20);
  assert.ok(Math.abs(summary.run_cost.models[0]!.computed_cost_usd! - 0.00888) < 1e-12);
});

test("embedded mode hides the reports-loaded bar", () => {
  const html = renderViewerHtml(buildReport([]), { asOf: "", rules: [] }, { embedded: true });
  assert.ok(html.includes("if(EMBEDDED||loadedReports.length===0)"), "embedded viewer hides the loader bar");
});

test("viewer only renders the score chart when score points exist", () => {
  const html = renderViewerHtml(buildReport([]), { asOf: "", rules: [] });
  assert.ok(
    html.includes("(hasScore?renderScatterChart(charts.cost_vs_score"),
    "score chart rendering is guarded by score availability",
  );
  assert.ok(html.includes("sc===null?'':'<span>score '"), "matrix cells omit missing scores");
  assert.ok(html.includes("(hasScore?'score, ':'')"), "matrix heading omits score when no scores exist");
});

test("chart points show cost immediately on hover", () => {
  const html = renderViewerHtml(buildReport([]), { asOf: "", rules: [] });
  assert.ok(html.includes("(point.harness||'harness')+' \\u00b7 '+(point.model||'<unknown>')"), "chart pills show harness and model");
  assert.ok(html.includes(".chart-tooltip.active{opacity:1}"), "hover reveals the tooltip");
  assert.ok(html.includes('class="chart-hit"'), "an invisible hit target makes each point easy to hover");
  assert.ok(html.includes("var costLabel='cost $'"), "tooltip displays the point cost");
  assert.ok(html.includes("var benchmarkDetail='benchmark '+point.suite+'/'+point.task"), "tooltip identifies the benchmark");
  assert.ok(html.includes("var harnessDetail='harness '"), "tooltip displays the harness");
  assert.ok(html.includes("var modelDetail='model '"), "tooltip displays the model");
  assert.ok(html.includes("var dots=[],tooltips=[],labelBoxes=[]"), "tooltips render after every point");
  assert.ok(html.includes("data-tooltip="), "points target their top-layer tooltip");
  assert.ok(html.includes(".chart-tooltip .chart-label-text{font-size:11px"), "tooltip text stays readable");
  assert.ok(html.includes("labelBoxes=[]"), "chart tracks placed label pills");
  assert.ok(html.includes("if(!overlaps){ly=candidate;break;}"), "chart moves pills away from collisions");
});

test("populated charts open an enlarged native dialog", () => {
  const html = renderViewerHtml(buildReport([]), { asOf: "", rules: [] });
  assert.ok(html.includes('<dialog id="chart-dialog"'), "viewer provides one shared native dialog");
  assert.ok(html.includes('data-chart-popup data-chart-title="'), "populated chart panels are clickable");
  assert.ok(html.includes('aria-haspopup="dialog" aria-controls="chart-dialog"'), "expand control identifies its dialog");
  assert.ok(html.includes("chartDialogBody.replaceChildren(frame)"), "dialog reuses the rendered chart");
  assert.ok(html.includes("chartDialog.showModal()"), "chart opens modally");
  assert.ok(html.includes(".chart-tick{fill:var(--mute);font-family:var(--mono);font-size:12px"), "chart labels use the larger type");
});

test("embedded viewer exposes model effort and tap-to-expand task descriptions", () => {
  const html = renderViewerHtml(
    buildReport([]),
    { asOf: "", rules: [] },
    {
      embedded: true,
      modelEfforts: { "gpt-5.6-sol": "ultra" },
      taskDescriptions: { "examples/sha256-node": "Iterated SHA-256 benchmark." },
    },
  );
  assert.ok(html.includes('"modelEfforts":{"gpt-5.6-sol":"ultra"}'));
  assert.ok(html.includes("var effortDetail=effort?'effort '+effort:''"));
  assert.ok(html.includes('<td class="task"><details><summary>'));
});

test("viewer omits the redundant cost rows section", () => {
  const html = renderViewerHtml(buildReport([]), { asOf: "", rules: [] });
  assert.ok(!html.includes("<h2>Cost rows</h2>"));
});

test("viewer surfaces failure reasons from the report results themselves", () => {
  const html = renderViewerHtml(buildReport([]), { asOf: "", rules: [] });
  assert.ok(html.includes("function failureReasonsFromRun("), "extracts reasons from each result");
  assert.ok(html.includes("correctness.failure_reasons=failureReasons"), "aggregates reasons onto the summary");
  assert.ok(html.includes("for(i=0;i<runs.length;i++){"), "includes infra-error failure reasons");
  assert.ok(html.includes("s.correctness.failure_reasons||[]"), "matrix cells read report failure reasons");
  assert.ok(html.includes("function compactFailureReason("), "builds a concise harness-error label");
  const start = html.indexOf("function compactFailureReason(");
  const end = html.indexOf("\n  function renderMatrixCell(", start);
  const compactFailureReason = runInNewContext(`(${html.slice(start, end).trim()})`) as (reasons: string[]) => string;
  assert.equal(compactFailureReason(["completion contract invalid: no JSON block found in agent's final message"]), "No JSON block found");
  assert.ok(html.includes('<details class="harness-error"><summary><span>Harness error: '));
  assert.ok(html.includes('class="harness-error__body"'), "keeps the full message in an expandable body");
  assert.ok(html.includes('class="fail"'), "renders full failure text with fail class");
});

test("viewer matrix and cards pool re-runs, keep infra repeats in their row, and never score an unmeasured cell", () => {
  const html = renderViewerHtml(buildReport([]), { asOf: "", rules: [] });
  const slice = (from: string, to: string) => {
    const start = html.indexOf(from);
    const end = html.indexOf(to, start);
    assert.ok(start >= 0 && end > start, from);
    return html.slice(start, end);
  };
  const repeat = (runId: string, task: string, repeatIndex: number, completion: number, exitReason = "success") => ({
    schema: "metabench/result/v1",
    run_id: runId,
    repeat_index: repeatIndex,
    benchmark: { suite: "s", task, instruction: "default", content_sha: "sha" },
    harness: { name: "h", model: "m" } as { name: string; model?: string },
    host: {},
    execution: { isolated: true } as Record<string, unknown>,
    run_cost: {
      wall_clock_seconds: 10,
      tokens_in: exitReason === "success" ? 10 : 0,
      tokens_out: 0,
      cache_read_tokens: 0,
      cache_creation_tokens: 0,
      cost_usd: 0.01,
      exit_reason: exitReason,
    } as Record<string, unknown> | undefined,
    correctness: { completion },
    agent_claim: { errors: [] },
  });
  const a0 = repeat("run-a", "t", 0, 0);
  a0.execution = { isolated: true, network: { mode: "model-apis", enforced: true, proxy_denied: 3 } };
  const infra = repeat("run-b", "t", 1, 0, "infra_error");
  delete infra.harness.model;
  const broken = repeat("run-d", "t", 0, 1);
  broken.run_cost = undefined;
  const results = [a0, repeat("run-b", "t", 0, 1), infra, repeat("run-c", "t2", 0, 0, "model_refusal"), broken];

  const out = runInNewContext(
    [
      slice("function normalizeModelId(", "\n  // Mirrors src/results/consumption.ts"),
      slice("function esc(", "\n  function chartTicks("),
      slice("function mergeReports(", "\n  function addReport("),
      `var merged=mergeReports([{schema:'metabench/report/v1',results:results}]);
      var t=merged.entries.filter(function(e){return e.task==='t';});
      var t2=merged.entries.filter(function(e){return e.task==='t2';});
      function card(list){var hs=summarizeHarnesses(poolCells(list));return renderHarnessCard(hs[0].label,hs[0].stats);}
      ({entries:merged.entries.length,cells:poolCells(merged.entries).length,card:card(merged.entries),
        emptyCard:card(t2),row:renderMatrixRow('s/t',t,['h \\u00b7 m']),
        unmeasured:renderMatrixRow('s/t2',t2,['h \\u00b7 m']),single:renderMatrixCell(t[0])});`,
    ].join("\n"),
    { PRICES: { rules: [] }, VIEWER_CONFIG: {}, results },
  ) as Record<string, string | number>;

  assert.equal(out.entries, 3, "one entry per run; the model-less infra repeat joins run-b, the broken result is skipped");
  assert.equal(out.cells, 2, "run-a and run-b share one task x harness cell");
  assert.match(String(out.card), /<span>1 rows<\/span>.*<h3>50\.0%<\/h3>/, "the refusal-only task is not a 0% row");
  assert.match(String(out.emptyCard), /<h3>-<\/h3>/);
  assert.match(String(out.row), /<b>50\.0%<\/b>/, "both runs are pooled, neither overwrites the other");
  assert.match(String(out.row), /h · m: egress denied 3 request\(s\)/);
  assert.match(String(out.unmeasured), /<td class="missing"><b>-<\/b>/);
  assert.match(String(out.single), /<b>0\.0% \(n=1\)<\/b>/);
});

test("viewer embeds a plan and derives UTC weekly buckets in the client", () => {
  const html = renderViewerHtml(buildReport([]), { asOf: "", rules: [] }, {
    plan: {
      schema: "metabench/plan/v1",
      generated_at: "2026-06-15T09:00:00.000Z",
      planned_start: "2026-06-15T10:00:00.000Z",
      timezone: "UTC",
      cells: [{
        harness: "claude-code",
        benchmark: "examples/sha256-node",
        model: "claude-opus-5",
        repeats: 1,
        rate_source: "history",
        rate: { tokens_in: 1000, tokens_out: 0, cache_read_tokens: 0, cache_creation_tokens: 0, wall_clock_seconds: 60 },
      }],
    },
  });
  assert.ok(html.includes('id="embedded-plan"'), "embeds plan.json next to the report");
  assert.ok(html.includes("function compareConsumption("), "derives planned vs actual at read time");
  const start = html.indexOf("function utcHourKey(");
  const end = html.indexOf("\n  function emptyConsumption(", start);
  const keys = runInNewContext(`${html.slice(start, end)}
    ({hour: utcHourKey('2026-06-15T10:32:00.000Z'), week: utcWeekKey('2025-12-29T12:00:00.000Z')});
  `) as { hour: string; week: string };
  assert.equal(keys.hour, "2026-06-15T10:00:00.000Z");
  assert.equal(keys.week, "2026-W01");
});
