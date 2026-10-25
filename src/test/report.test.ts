import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  loadReportSources,
  loadSummaries,
  buildReport,
  comparabilityWarnings,
  deriveEntries,
  renderViewerHtml,
} from "../results/report.js";
import type { RunSummary, StatBlock } from "../results/aggregate.js";
import { preferredCost } from "../results/cost.js";
import { BUILTIN_PRICES } from "../results/pricing.js";
import type { RunArtifact, RunResult } from "../results/schema.js";
import { buildCodexProvenance } from "../adapters/codex-config.js";
import { readRunArtifact, writeRunArtifact } from "../results/writer.js";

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
      missing_required_files: [],
    },
    artifacts: { judge: "judge.json" },
  };
}

async function writeSummary(dir: string, summary: unknown): Promise<string> {
  await mkdir(dir, { recursive: true });
  const path = join(dir, "summary.json");
  await writeFile(path, JSON.stringify(summary, null, 2), "utf8");
  return path;
}

async function writeArtifacts(dir: string, result: RunResult): Promise<string> {
  await mkdir(dir, { recursive: true });
  const { correctness, ...run } = result;
  await writeFile(
    join(dir, "run.json"),
    JSON.stringify({
      ...run,
      schema: "metabench/run/v1",
      missing_required_files: correctness.missing_required_files,
    }, null, 2),
    "utf8",
  );
  const path = join(dir, "judge.json");
  await writeFile(
    path,
    JSON.stringify({
      completion: correctness.completion,
      ...(typeof correctness.score === "number" ? { score: correctness.score } : {}),
      duration: 0,
    }, null, 2),
    "utf8",
  );
  return path;
}

test("loadReportSources joins minimal judge.json output onto sibling run.json metadata", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-report-"));
  const run = makeRun();
  run.run_cost = {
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
    exit_reason: "agent_error",
  };
  run.correctness = { completion: 0.75, score: 77.5, missing_required_files: [] };
  const judgePath = await writeArtifacts(join(root, "0"), run);

  const results = await loadReportSources([judgePath]);
  assert.equal(results.length, 1);
  assert.equal(results[0]!.run_cost.tokens_in, 999);
  assert.equal(results[0]!.run_cost.models?.[0]?.model, "gpt-5.5");
  assert.equal(results[0]!.run_cost.exit_reason, "agent_error");
  assert.equal(results[0]!.correctness.completion, 0.75);
  assert.equal(results[0]!.correctness.score, 77.5);
  assert.equal(results[0]!.correctness.duration, 0);
});

test("loadReportSources requires both run.json and judge.json", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-report-"));
  await writeArtifacts(join(root, "0"), makeRun({ repeatIndex: 0 }));
  await writeArtifacts(join(root, "1"), makeRun({ repeatIndex: 1 }));
  await writeFile(join(root, "1", "run.json"), "not json", "utf8");
  await mkdir(join(root, "2"), { recursive: true });
  await writeFile(join(root, "2", "judge.json"), JSON.stringify({ completion: 1 }), "utf8");

  const results = await loadReportSources([root]);
  assert.equal(results.length, 1);
  assert.equal(results[0]!.repeat_index, 0);
});

test("loadReportSources rejects unversioned or malformed extension provenance", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-report-provenance-"));
  const result = makeRun();
  const { correctness, ...run } = result;
  await writeFile(join(root, "run.json"), JSON.stringify({
    ...run,
    schema: "metabench/run/v1",
    harness: {
      ...run.harness,
      plugins: {
        config_dir: "/tmp/legacy",
        marketplaces: [],
        installed: [],
        mcp_servers: [],
        skills: [],
      },
    },
    missing_required_files: correctness.missing_required_files,
  }), "utf8");
  await writeFile(join(root, "judge.json"), JSON.stringify({ completion: 1, duration: 0 }), "utf8");

  assert.deepEqual(await loadReportSources([root]), []);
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

test("loadReportSources rejects malformed extension provenance in direct report.json results", async () => {
  const dir = await mkdtemp(join(tmpdir(), "metabench-report-provenance-"));
  const valid = makeRun({ repeatIndex: 0 });
  const malformed = makeRun({ repeatIndex: 1 });
  malformed.harness.plugins = {
    marketplaces: [],
    installed: [],
    mcp_servers: [],
    skills: [],
  } as unknown as RunResult["harness"]["plugins"];
  const path = join(dir, "report.json");
  await writeFile(path, JSON.stringify(buildReport([valid, malformed]), null, 2), "utf8");

  const results = await loadReportSources([path]);
  assert.deepEqual(results.map((result) => result.repeat_index), [0]);
});

test("run artifacts and reports retain explicit allowlisted harness settings", async () => {
  const dir = await mkdtemp(join(tmpdir(), "metabench-report-settings-"));
  try {
    const result = makeRun({ harness: "codex" });
    result.harness.settings = { effort: "ultra", ultracode: false };
    result.harness.plugins = buildCodexProvenance({
      configDir: "/private/config-path", spec: { config: { model_reasoning_effort: "ultra" } },
      pluginListJson: "[]", skills: [], extraArgs: ["--disable", "ultracode"],
    });
    await writeArtifacts(dir, result);
    assert.deepEqual((await readRunArtifact(join(dir, "run.json")))?.harness.plugins?.settings, {
      effort: "ultra", ultracode: false,
    });
    const loaded = await loadReportSources([dir]);
    assert.deepEqual(loaded[0]?.harness.settings, { effort: "ultra", ultracode: false });
    assert.deepEqual(loaded[0]?.harness.plugins, result.harness.plugins);
    const report = join(dir, "report.json");
    await writeFile(report, JSON.stringify(buildReport(loaded)));
    assert.deepEqual((await loadReportSources([report]))[0]?.harness.plugins?.settings, {
      effort: "ultra", ultracode: false,
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("common settings require effort while historical feature-only plugin settings remain readable", async () => {
  const dir = await mkdtemp(join(tmpdir(), "metabench-report-legacy-settings-"));
  try {
    const legacy = makeRun({ repeatIndex: 0 });
    legacy.harness.plugins = {
      schema: "metabench/harness-extensions/v2", marketplaces: [], installed: [], mcp_servers: [], skills: [],
      settings: { ultracode: true },
    };
    const invalid = makeRun({ repeatIndex: 1 });
    invalid.harness.settings = { ultracode: true } as never;
    const valid = makeRun({ repeatIndex: 2 });
    valid.harness.settings = { effort: "not_applicable" };
    const path = join(dir, "report.json");
    await writeFile(path, JSON.stringify(buildReport([legacy, invalid, valid])));
    const loaded = await loadReportSources([path]);
    assert.deepEqual(loaded.map((run) => run.repeat_index), [0, 2]);
    assert.deepEqual(loaded[0]?.harness.plugins?.settings, { ultracode: true });
    invalid.harness.settings = { effort: "invalid-private-value" } as never;
    const { correctness, ...run } = invalid;
    const artifact = { ...run, schema: "metabench/run/v1", missing_required_files: correctness.missing_required_files } as RunArtifact;
    await assert.rejects(writeRunArtifact(join(dir, "invalid.json"), artifact), {
      message: "invalid harness execution settings",
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("loadReportSources returns raw repeats that deriveEntries groups into a report entry", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-report-"));
  await writeArtifacts(join(root, "run", "0"), makeRun({ repeatIndex: 0, completion: 0.5, costUsd: 0.2 }));
  await writeArtifacts(join(root, "run", "1"), makeRun({ repeatIndex: 1, completion: 1, costUsd: 0.4 }));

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
  await writeArtifacts(join(root, "leaf", "0"), makeRun({ model: "raw-model" }));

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
  // gpt-5 is priced, so computed_cost_usd is derived from the raw tokens.
  assert.ok(entries[0]!.summary.run_cost.computed_cost_usd.n > 0, "priced model yields a derived cost");
});

test("an infra_error repeat with no model stays in its run's row instead of a phantom <unknown> one", () => {
  const infra = makeRun({ repeatIndex: 2, completion: 0 });
  delete infra.harness.model;
  infra.run_cost.exit_reason = "infra_error";
  const entries = deriveEntries([makeRun({ repeatIndex: 0 }), makeRun({ repeatIndex: 1 }), infra]);
  assert.equal(entries.length, 1);
  assert.equal(entries[0]!.model, "raw-model");
  assert.equal(entries[0]!.summary.repeats, 3);
  assert.equal(entries[0]!.summary.scored_repeats, 2);
  assert.deepEqual(entries[0]!.summary.run_cost.exit_reasons, { success: 2, infra_error: 1 });
  assert.deepEqual(comparabilityWarnings(entries), []);
});

test("a scored repeat that died before reporting its model does not relabel the run", () => {
  const crashed = makeRun({ repeatIndex: 0, completion: 0 });
  delete crashed.harness.model;
  crashed.run_cost.exit_reason = "agent_error";
  const entries = deriveEntries([crashed, makeRun({ repeatIndex: 1 }), makeRun({ repeatIndex: 2 })]);
  assert.equal(entries.length, 1);
  assert.equal(entries[0]!.model, "raw-model");
  assert.equal(entries[0]!.summary.scored_repeats, 3);
});

test("loadReportSources carries judge.json details into correctness", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-report-details-"));
  const judgePath = await writeArtifacts(join(root, "0"), makeRun());
  const details = { parts_matched: 12, verdict: "partial", valid_ldr: true };
  await writeFile(judgePath, JSON.stringify({ completion: 0.5, duration: 0, details }), "utf8");

  const results = await loadReportSources([root]);
  assert.deepEqual(results[0]!.correctness.details, details);
});

test("loadReportSources never reads results planted in a preserved agent workspace", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-report-forged-"));
  const repeatDir = join(root, "run", "0");
  await writeArtifacts(repeatDir, makeRun());
  const forged = makeRun({ repeatIndex: 5, harness: "codex", model: "gpt-forged" });
  await writeArtifacts(join(repeatDir, "workspace", "work", "forged"), forged);
  await writeFile(join(repeatDir, "workspace", "report.json"), JSON.stringify(buildReport([forged])), "utf8");
  // Persisted declared outputs and the judge workspace are authored by the run too.
  await writeArtifacts(join(repeatDir, "output", "forged"), forged);
  await writeFile(join(repeatDir, "output", "report.json"), JSON.stringify(buildReport([forged])), "utf8");
  await writeArtifacts(join(repeatDir, "judge", "forged"), forged);
  await writeFile(join(repeatDir, "judge", "report.json"), JSON.stringify(buildReport([forged])), "utf8");
  await writeArtifacts(join(repeatDir, "sessions", "forged"), forged);
  await writeFile(join(repeatDir, "sessions", "report.json"), JSON.stringify(buildReport([forged])), "utf8");

  const results = await loadReportSources([root]);
  assert.deepEqual(results.map((r) => r.harness.name), ["echo"]);
});

test("a repeat dir's workspace is skipped even before run.json exists, but a suite named workspace/output/judge is read", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-report-ws-"));
  // Hard kill after workspace/ or sessions/ landed in repeat 1 before any marker file.
  await writeArtifacts(join(root, "run", "s", "t", "1", "workspace", "forged"), makeRun({ harness: "codex" }));
  await writeArtifacts(join(root, "run", "s", "t", "1", "sessions", "forged"), makeRun({ harness: "codex" }));
  // Legitimate results trees whose suite is literally "workspace", "output", "judge", or "sessions".
  await writeArtifacts(join(root, "run", "workspace", "t", "0"), makeRun());
  await writeArtifacts(join(root, "run", "output", "t", "0"), makeRun({ repeatIndex: 1 }));
  await writeArtifacts(join(root, "run", "judge", "t", "0"), makeRun({ repeatIndex: 3 }));
  await writeArtifacts(join(root, "run", "sessions", "t", "0"), makeRun({ repeatIndex: 5 }));
  // output/ and judge/ are created only after run.json, so a numeric parent alone
  // does not mark them (e.g. --results-dir /ci/builds/1234/output).
  await writeArtifacts(join(root, "1234", "output", "run", "t", "0"), makeRun({ repeatIndex: 2 }));
  await writeArtifacts(join(root, "1234", "judge", "run", "t", "0"), makeRun({ repeatIndex: 4 }));

  const results = await loadReportSources([root]);
  assert.deepEqual(results.map((result) => result.repeat_index).sort((a, b) => a - b), [0, 1, 2, 3, 4, 5]);
});

test("loadReportSources skips report.json results without a valid cost or completion", async () => {
  const dir = await mkdtemp(join(tmpdir(), "metabench-report-shape-"));
  const noCost: Partial<RunResult> = makeRun({ repeatIndex: 1 });
  delete noCost.run_cost;
  // The pre-release result/v1 correctness shape, before completion existed.
  const oldShape = { ...makeRun({ repeatIndex: 2 }), correctness: { fixtures_total: 3, fixtures_passed: 3, pass_rate: 1 } };
  const path = join(dir, "report.json");
  // Summarizing reads benchmark and execution; a result missing either would throw.
  const noExecution: Partial<RunResult> = makeRun({ repeatIndex: 3 });
  delete noExecution.execution;
  const noBenchmark: Partial<RunResult> = makeRun({ repeatIndex: 4 });
  delete noBenchmark.benchmark;
  const report = { ...buildReport([]), results: [makeRun({ repeatIndex: 0 }), noCost, oldShape, noExecution, noBenchmark] };
  await writeFile(path, JSON.stringify(report), "utf8");

  const results = await loadReportSources([path]);
  assert.deepEqual(results.map((r) => r.repeat_index), [0]);
  assert.equal(deriveEntries(results).length, 1);
});

test("preferred cost falls back to reported cost when computed cost priced only some repeats", () => {
  const withModels = (repeatIndex: number, models: string[]): RunResult => {
    const run = makeRun({ repeatIndex, costUsd: repeatIndex === 0 ? 1.5 : 4.7 });
    run.run_cost.models = models.map((model) => ({
      model,
      tokens_in: 100 / models.length,
      tokens_out: 50 / models.length,
      cache_read_tokens: 0,
      cache_creation_tokens: 0,
    }));
    return run;
  };
  // Repeats 1-2 used an unpriced subagent, so only repeat 0 gets a computed cost.
  const partial = deriveEntries([
    withModels(0, ["claude-fable-5-1"]),
    withModels(1, ["claude-fable-5-1", "unpriced-subagent"]),
    withModels(2, ["claude-fable-5-1", "unpriced-subagent"]),
  ], BUILTIN_PRICES)[0]!.summary;
  assert.equal(partial.run_cost.computed_cost_usd.n, 1);
  assert.equal(preferredCost(partial), partial.run_cost.cost_usd);
  assert.equal(preferredCost(partial).n, 3);

  const full = deriveEntries(
    [withModels(0, ["claude-fable-5-1"]), withModels(1, ["claude-fable-5-1"])],
    BUILTIN_PRICES,
  )[0]!.summary;
  assert.equal(preferredCost(full), full.run_cost.computed_cost_usd);
});
