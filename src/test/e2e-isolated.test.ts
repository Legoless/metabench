import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { exec } from "../util/exec.js";

// End-to-end pipeline tests: spawn the real CLI (bin/metabench.js) with the echo
// harness against a temp Docker-isolated benchmark. This keeps the CLI path pinned
// without depending on a checked-in diagnostics benchmark.
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const cliPath = join(repoRoot, "bin", "metabench.js");

interface CliResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

function runCli(args: string[]): Promise<CliResult> {
  const env = { ...process.env };
  delete env.METABENCH_KEEP_WORKSPACE;
  env.METABENCH_TEST_ECHO_ADAPTER = "1";
  return new Promise((resolveRun, rejectRun) => {
    execFile(
      process.execPath,
      [cliPath, ...args],
      { cwd: repoRoot, env, timeout: 90_000, maxBuffer: 32 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (!err) {
          resolveRun({ exitCode: 0, stdout, stderr });
          return;
        }
        const code = (err as NodeJS.ErrnoException).code;
        if (typeof code === "number") {
          resolveRun({ exitCode: code, stdout, stderr });
          return;
        }
        rejectRun(new Error(`CLI did not exit normally: ${err.message}\nstderr:\n${stderr}`));
      },
    );
  });
}

async function hasDockerFixtureImage(): Promise<boolean> {
  const docker = await exec("docker", ["version"], { timeoutMs: 10_000 });
  if (docker.exitCode !== 0) return false;
  const image = await exec("docker", ["image", "inspect", "node:22-slim"], { timeoutMs: 10_000 });
  return image.exitCode === 0;
}

async function writeBenchmarksRoot(opts: { failingRespond?: boolean } = {}): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "metabench-e2e-bench-"));
  const dir = join(root, "smoke", "isolated");
  await mkdir(join(dir, "workspace"), { recursive: true });
  await mkdir(join(dir, "judge"), { recursive: true });
  await mkdir(join(dir, "reference", "text", "solution"), { recursive: true });
  await writeFile(join(dir, "prompt.md"), "Write hello to answer.txt.\n", "utf8");
  await writeFile(join(dir, "reference", "text", "solution", "answer.txt"), "hello\n", "utf8");
  await writeFile(join(dir, "Dockerfile"), "FROM node:22-slim\nRUN mkdir -p /workspace /benchmark /out\n", "utf8");
  await writeFile(
    join(dir, "judge", "fixtures.json"),
    JSON.stringify({ expected_hex: Buffer.from("hello\n", "utf8").toString("hex") }, null, 2) + "\n",
    "utf8",
  );
  await writeFile(
    join(dir, "judge", "respond.js"),
    opts.failingRespond
      ? "process.exit(7);\n"
      : [
          "const fs = require('fs');",
          "const value = fs.existsSync('/workspace/answer.txt') ? fs.readFileSync('/workspace/answer.txt', 'utf8') : '';",
          "fs.writeFileSync(process.env.METABENCH_OUT, JSON.stringify({ value }, null, 2));",
          "",
        ].join("\n"),
    "utf8",
  );
  await writeFile(
    join(dir, "judge", "judge.js"),
    [
      "const fs = require('fs');",
      "const response = JSON.parse(fs.readFileSync(process.env.METABENCH_RESPONSES, 'utf8'));",
      "const fixtures = JSON.parse(fs.readFileSync('/benchmark/judge/fixtures.json', 'utf8'));",
      "const expected = Buffer.from(fixtures.expected_hex, 'hex').toString('utf8');",
      "const ok = response.value === expected;",
      "fs.writeFileSync(process.env.METABENCH_OUT, JSON.stringify({",
      "  passed: ok ? 1 : 0,",
      "  failed: ok ? 0 : 1,",
      "  total: 1,",
      "  failures: ok ? [] : [{ name: 'answer.txt', expected, actual: response.value }],",
      "  duration_seconds: 0,",
      "  completion: ok ? 100 : 0,",
      "  score: ok ? 100 : 0,",
      "  score_label: 'echo_text'",
      "}, null, 2));",
      "",
    ].join("\n"),
    "utf8",
  );
  await chmod(join(dir, "judge", "respond.js"), 0o755);
  await chmod(join(dir, "judge", "judge.js"), 0o755);
  await writeFile(
    join(dir, "benchmark.json"),
    JSON.stringify(
      {
        schema: "metabench/benchmark/v1",
        suite: "smoke",
        task: "isolated",
        title: "Isolated smoke benchmark",
        prompt_file: "prompt.md",
        instructions: [
          {
            id: "text",
            language: "text",
            workspace_template: "workspace",
            output: { files: ["answer.txt"] },
            judge: {
              command:
                'export METABENCH_RESPONSES=/tmp/mb_responses.json; ( set -e; export METABENCH_OUT="$METABENCH_RESPONSES"; node judge/respond.js ) && ( set -e; node judge/judge.js )',
            },
          },
        ],
      },
      null,
      2,
    ) + "\n",
    "utf8",
  );
  return root;
}

async function writeBrokenDockerBenchmark(root: string): Promise<void> {
  const dir = join(root, "broken", "dockerfile");
  await mkdir(join(dir, "workspace"), { recursive: true });
  await mkdir(join(dir, "judge"), { recursive: true });
  await writeFile(join(dir, "prompt.md"), "This benchmark has an intentionally invalid Dockerfile.\n", "utf8");
  await writeFile(join(dir, "Dockerfile"), "NOT A VALID DOCKERFILE\n", "utf8");
  await writeFile(join(dir, "judge", "respond.js"), "process.exit(0);\n", "utf8");
  await writeFile(join(dir, "judge", "judge.js"), "process.exit(0);\n", "utf8");
  await chmod(join(dir, "judge", "respond.js"), 0o755);
  await chmod(join(dir, "judge", "judge.js"), 0o755);
  await writeFile(
    join(dir, "benchmark.json"),
    JSON.stringify(
      {
        schema: "metabench/benchmark/v1",
        suite: "broken",
        task: "dockerfile",
        title: "Broken Dockerfile benchmark",
        prompt_file: "prompt.md",
        instructions: [
          {
            id: "text",
            language: "text",
            workspace_template: "workspace",
            output: { files: ["answer.txt"] },
            judge: {
              command:
                'export METABENCH_RESPONSES=/tmp/mb_responses.json; ( set -e; export METABENCH_OUT="$METABENCH_RESPONSES"; node judge/respond.js ) && ( set -e; node judge/judge.js )',
            },
          },
        ],
      },
      null,
      2,
    ) + "\n",
    "utf8",
  );
}

async function findFiles(root: string, name: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const full = join(root, entry.name);
    if (entry.isDirectory()) {
      found.push(...(await findFiles(full, name)));
    } else if (entry.isFile() && entry.name === name) {
      found.push(full);
    }
  }
  return found;
}

interface SummaryJson {
  schema: string;
  repeats: number;
  correctness: { all_passed_count: number; pass_rate: { mean: number } };
  run_cost: { exit_reasons: Record<string, number> };
  execution: { docker_enabled: boolean; isolated: boolean };
}

async function readSummary(resultsDir: string): Promise<{ summary: SummaryJson; dir: string }> {
  const matches = await findFiles(resultsDir, "summary.json");
  assert.equal(matches.length, 1, `expected one summary.json, found: ${matches.join(", ") || "(none)"}`);
  const path = matches[0]!;
  const summary = JSON.parse(await readFile(path, "utf8")) as SummaryJson;
  return { summary, dir: dirname(path) };
}

test("e2e: echo harness passes an isolated Docker benchmark", { timeout: 100_000 }, async (t) => {
  if (!(await hasDockerFixtureImage())) {
    t.skip("Docker with local node:22-slim image is required for CLI e2e");
    return;
  }
  const benchmarksRoot = await writeBenchmarksRoot();
  const resultsDir = await mkdtemp(join(tmpdir(), "metabench-e2e-pass-"));
  const res = await runCli([
    "run",
    "--harness", "echo",
    "--benchmark", "smoke/isolated",
    "--repeat", "1",
    "--results-dir", resultsDir,
    "--benchmarks-dir", benchmarksRoot,
  ]);
  assert.equal(res.exitCode, 0, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
  assert.match(res.stdout, /Run summary/);
  assert.match(res.stdout, /Metric\s+Value/);

  const { summary } = await readSummary(resultsDir);
  assert.equal(summary.schema, "metabench/summary/v1");
  assert.equal(summary.repeats, 1);
  assert.equal(summary.correctness.all_passed_count, 1);
  assert.deepEqual(summary.run_cost.exit_reasons, { success: 1 });
  assert.equal(summary.execution.docker_enabled, true);
  assert.equal(summary.execution.isolated, true);
});

test("e2e: run --json emits parseable summary JSON", { timeout: 100_000 }, async (t) => {
  if (!(await hasDockerFixtureImage())) {
    t.skip("Docker with local node:22-slim image is required for CLI e2e");
    return;
  }
  const benchmarksRoot = await writeBenchmarksRoot();
  const resultsDir = await mkdtemp(join(tmpdir(), "metabench-e2e-json-"));
  const res = await runCli([
    "--json",
    "run",
    "--harness", "echo",
    "--benchmark", "smoke/isolated",
    "--repeat", "1",
    "--results-dir", resultsDir,
    "--benchmarks-dir", benchmarksRoot,
  ]);
  assert.equal(res.exitCode, 0, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
  assert.doesNotMatch(res.stdout, /\x1B\[/);
  assert.doesNotMatch(res.stdout, /Run summary/);

  const summary = JSON.parse(res.stdout) as SummaryJson;
  assert.equal(summary.schema, "metabench/summary/v1");
  assert.equal(summary.repeats, 1);
  assert.deepEqual(summary.run_cost.exit_reasons, { success: 1 });
});

test("e2e: a failing respond stage is an agent error", { timeout: 100_000 }, async (t) => {
  if (!(await hasDockerFixtureImage())) {
    t.skip("Docker with local node:22-slim image is required for CLI e2e");
    return;
  }
  const benchmarksRoot = await writeBenchmarksRoot({ failingRespond: true });
  const resultsDir = await mkdtemp(join(tmpdir(), "metabench-e2e-fail-"));
  const res = await runCli([
    "run",
    "--harness", "echo",
    "--benchmark", "smoke/isolated",
    "--repeat", "1",
    "--results-dir", resultsDir,
    "--benchmarks-dir", benchmarksRoot,
  ]);
  assert.equal(res.exitCode, 0, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`);

  const { summary, dir } = await readSummary(resultsDir);
  assert.deepEqual(summary.run_cost.exit_reasons, { agent_error: 1 });
  assert.equal(summary.correctness.all_passed_count, 0);
  assert.equal(summary.correctness.pass_rate.mean, 0);

  const repeatDir = join(dir, "0");
  const testResult = JSON.parse(await readFile(join(repeatDir, "test-result.json"), "utf8")) as {
    skipped_reason?: string;
  };
  assert.ok(testResult.skipped_reason?.startsWith("grading failed"));
  await assert.rejects(stat(join(repeatDir, "workspace")), "workspace/ must not be preserved for scored agent errors");
});

test("e2e: matrix run writes chart-ready report data", { timeout: 100_000 }, async (t) => {
  if (!(await hasDockerFixtureImage())) {
    t.skip("Docker with local node:22-slim image is required for CLI e2e");
    return;
  }
  const benchmarksRoot = await writeBenchmarksRoot();
  const root = await mkdtemp(join(tmpdir(), "metabench-e2e-matrix-"));
  const resultsDir = join(root, "results");
  const reportDir = join(root, "report");
  const res = await runCli([
    "run",
    "--all",
    "--harness", "echo",
    "--benchmark", "smoke/isolated",
    "--repeat", "1",
    "--results-dir", resultsDir,
    "--report-dir", reportDir,
    "--benchmarks-dir", benchmarksRoot,
  ]);
  assert.equal(res.exitCode, 0, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
  assert.match(res.stdout, /Metabench report/);
  assert.match(res.stdout, /Task\s+Harness\s+Model/);
  assert.match(res.stderr, /Run summary/);
  assert.match(res.stderr, /Metric\s+Value/);

  const report = JSON.parse(await readFile(join(reportDir, "report.json"), "utf8")) as {
    schema: string;
    charts: {
      cost_vs_completion: { suite: string; task: string; completion: number }[];
      cost_vs_score: { suite: string; task: string; score: number }[];
    };
  };
  assert.equal(report.schema, "metabench/report/v1");
  assert.equal(report.charts.cost_vs_completion.length, 1);
  assert.equal(report.charts.cost_vs_completion[0]!.suite, "smoke");
  assert.equal(report.charts.cost_vs_completion[0]!.task, "isolated");
  assert.equal(report.charts.cost_vs_completion[0]!.completion, 100);
  assert.equal(report.charts.cost_vs_score.length, 1);
  assert.equal(report.charts.cost_vs_score[0]!.score, 100);

  const md = await readFile(join(reportDir, "report.md"), "utf8");
  assert.ok(md.includes("## Chart data"));
  assert.ok(md.includes("### Cost vs completion"));

  const jsonReport = await runCli([
    "--json",
    "report",
    join(reportDir, "report.json"),
    "--out", join(root, "rerendered-report"),
  ]);
  assert.equal(jsonReport.exitCode, 0, `stdout:\n${jsonReport.stdout}\nstderr:\n${jsonReport.stderr}`);
  assert.doesNotMatch(jsonReport.stdout, /\x1B\[/);
  assert.doesNotMatch(jsonReport.stdout, /Metabench report/);
  const rendered = JSON.parse(jsonReport.stdout) as { schema: string; entries: unknown[] };
  assert.equal(rendered.schema, "metabench/report/v1");
  assert.equal(rendered.entries.length, 1);
});

test("e2e: matrix run --json wraps failed combinations", { timeout: 100_000 }, async (t) => {
  if (!(await hasDockerFixtureImage())) {
    t.skip("Docker with local node:22-slim image is required for CLI e2e");
    return;
  }
  const benchmarksRoot = await writeBenchmarksRoot();
  await writeBrokenDockerBenchmark(benchmarksRoot);
  const root = await mkdtemp(join(tmpdir(), "metabench-e2e-matrix-json-fail-"));
  const resultsDir = join(root, "results");
  const reportDir = join(root, "report");
  const res = await runCli([
    "--json",
    "run",
    "--all",
    "--harness", "echo",
    "--benchmark", "smoke/isolated",
    "--benchmark", "broken/dockerfile",
    "--repeat", "1",
    "--results-dir", resultsDir,
    "--report-dir", reportDir,
    "--benchmarks-dir", benchmarksRoot,
  ]);
  assert.equal(res.exitCode, 1, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
  assert.doesNotMatch(res.stdout, /\x1B\[/);

  const output = JSON.parse(res.stdout) as {
    ok: boolean;
    error: string;
    report: { schema: string; entries: unknown[] };
    failures: Array<{ harness: string; benchmark: string; error: string }>;
  };
  assert.equal(output.ok, false);
  assert.match(output.error, /matrix completed with 1 failed combination/);
  assert.equal(output.report.schema, "metabench/report/v1");
  assert.equal(output.report.entries.length, 1);
  assert.deepEqual(output.failures.map((failure) => `${failure.harness}:${failure.benchmark}`), [
    "echo:broken/dockerfile",
  ]);
  assert.match(output.failures[0]!.error, /docker/i);

  const persisted = JSON.parse(await readFile(join(reportDir, "report.json"), "utf8")) as {
    schema: string;
    entries: unknown[];
  };
  assert.equal(persisted.schema, "metabench/report/v1");
  assert.equal(persisted.entries.length, 1);
});
