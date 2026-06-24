import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, cp, mkdir, mkdtemp, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// End-to-end pipeline tests: spawn the real CLI (bin/metabench.js) with the echo
// harness against diagnostics/hello. These pass --no-docker explicitly so the
// host execution path is pinned without encoding Docker policy in benchmark JSON.
//
// This file compiles to dist/test/e2e-hello.test.js, so the repo root is ../../.
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const cliPath = join(repoRoot, "bin", "metabench.js");

interface CliResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

function runCli(args: string[]): Promise<CliResult> {
  // An operator's METABENCH_KEEP_WORKSPACE=1 would defeat the workspace-cleanup
  // assertion below — strip it so the orchestrator's default behavior is pinned.
  const env = { ...process.env };
  delete env.METABENCH_KEEP_WORKSPACE;
  return new Promise((resolveRun, rejectRun) => {
    execFile(
      process.execPath,
      [cliPath, ...args],
      { cwd: repoRoot, env, timeout: 55_000, maxBuffer: 32 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (!err) {
          resolveRun({ exitCode: 0, stdout, stderr });
          return;
        }
        // A non-zero exit is a legitimate outcome under test; only a spawn
        // failure (string code, e.g. ENOENT) or a kill (timeout) is an error.
        const code = (err as NodeJS.ErrnoException).code;
        if (typeof code === "number") {
          resolveRun({ exitCode: code, stdout, stderr });
          return;
        }
        rejectRun(
          new Error(`CLI did not exit normally: ${err.message}\nstderr:\n${stderr}`),
        );
      },
    );
  });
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
  scored_repeats: number;
  correctness: { all_passed_count: number; pass_rate: { mean: number } };
  run_cost: { exit_reasons: Record<string, number> };
  execution: { docker_enabled: boolean; isolated: boolean };
}

// Locate the single summary.json under a fresh results dir by walking it
// (layout: <resultsRoot>/<runId>/<suite>/<task>/summary.json).
async function readSummary(resultsDir: string): Promise<{ summary: SummaryJson; dir: string }> {
  const matches = await findFiles(resultsDir, "summary.json");
  assert.equal(
    matches.length,
    1,
    `expected exactly one summary.json under ${resultsDir}, found: ${matches.join(", ") || "(none)"}`,
  );
  const path = matches[0]!;
  const summary = JSON.parse(await readFile(path, "utf8")) as SummaryJson;
  return { summary, dir: dirname(path) };
}

test(
  "e2e: echo harness on diagnostics/hello passes end to end on the host",
  { timeout: 60_000 },
  async () => {
    const resultsDir = await mkdtemp(join(tmpdir(), "metabench-e2e-hello-pass-"));
    const res = await runCli([
      "run",
      "--harness", "echo",
      "--benchmark", "diagnostics/hello",
      "--repeat", "1",
      "--results-dir", resultsDir,
      "--no-docker",
    ]);
    assert.equal(
      res.exitCode,
      0,
      `CLI must exit 0 on a clean run.\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`,
    );

    const { summary } = await readSummary(resultsDir);
    assert.equal(summary.schema, "metabench/summary/v1");
    assert.equal(summary.repeats, 1);
    assert.equal(
      summary.correctness.all_passed_count,
      1,
      "the echo-synthesized diagnostic output must pass the hello fixture",
    );
    assert.deepEqual(
      summary.run_cost.exit_reasons,
      { success: 1 },
      "the single repeat must exit with reason success",
    );
    assert.equal(
      summary.execution.docker_enabled,
      false,
      "--no-docker should record execution.docker_enabled=false",
    );
  },
);

test(
  "e2e: a failing test stage is an agent error, not an infra failure",
  { timeout: 60_000 },
  async () => {
    // Copy the benchmark into a temp benchmarks root and sabotage its test
    // stage command: the script exits 7 without writing $METABENCH_OUT. That is an
    // agent-stage contract violation, scored zero — never an infra error.
    const benchRoot = await mkdtemp(join(tmpdir(), "metabench-e2e-hello-bench-"));
    const srcBench = join(repoRoot, "benchmarks", "diagnostics", "hello");
    const dstBench = join(benchRoot, "diagnostics", "hello");
    await mkdir(dirname(dstBench), { recursive: true });
    await cp(srcBench, dstBench, { recursive: true });

    const failingScript = join(dstBench, "judge", "run.sh");
    await writeFile(failingScript, "#!/usr/bin/env bash\nexit 7\n", "utf8");
    await chmod(failingScript, 0o755);

    const resultsDir = await mkdtemp(join(tmpdir(), "metabench-e2e-hello-fail-"));
    const res = await runCli([
      "run",
      "--harness", "echo",
      "--benchmark", "diagnostics/hello",
      "--repeat", "1",
      "--results-dir", resultsDir,
      "--benchmarks-dir", benchRoot,
      "--no-docker",
    ]);
    assert.equal(
      res.exitCode,
      0,
      `agent-stage failure must not fail the CLI (it is scored, not thrown).\n` +
        `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`,
    );

    const { summary, dir } = await readSummary(resultsDir);
    assert.equal(summary.repeats, 1);
    assert.deepEqual(
      summary.run_cost.exit_reasons,
      { agent_error: 1 },
      "a failing agent-code stage must be recorded as agent_error, not infra_error",
    );
    assert.equal(summary.correctness.all_passed_count, 0);
    assert.equal(summary.correctness.pass_rate.mean, 0);

    const repeatDir = join(dir, "0");
    const testResult = JSON.parse(
      await readFile(join(repeatDir, "test-result.json"), "utf8"),
    ) as { passed: number; total: number; skipped_reason?: string };
    assert.ok(
      testResult.skipped_reason?.startsWith("test stage failed"),
      `test-result.json must carry a skipped_reason starting with "test stage failed", ` +
        `got: ${JSON.stringify(testResult.skipped_reason)}`,
    );
    assert.equal(testResult.passed, 0);
    assert.equal(testResult.total, 0);

    // The repeat completed (scored as agent_error) rather than throwing, so the
    // tmp workspace is cleaned up. Only repeats that throw (infra errors)
    // preserve workspace/ inside the repeat dir — pin that distinction.
    await assert.rejects(
      stat(join(repeatDir, "workspace")),
      "workspace/ must NOT be preserved for a scored (non-thrown) repeat",
    );
  },
);

test(
  "e2e: matrix run writes chart-ready report data",
  { timeout: 60_000 },
  async () => {
    const root = await mkdtemp(join(tmpdir(), "metabench-e2e-matrix-"));
    const resultsDir = join(root, "results");
    const reportDir = join(root, "report");
    const res = await runCli([
      "run",
      "--all",
      "--harness", "echo",
      "--benchmark", "diagnostics/hello",
      "--repeat", "1",
      "--results-dir", resultsDir,
      "--report-dir", reportDir,
      "--no-docker",
    ]);
    assert.equal(
      res.exitCode,
      0,
      `matrix run must exit 0 for the selected echo/hello combination.\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`,
    );

    const report = JSON.parse(await readFile(join(reportDir, "report.json"), "utf8")) as {
      schema: string;
      charts: {
        cost_vs_completion: { suite: string; task: string; completion: number }[];
        cost_vs_score: { suite: string; task: string; score: number }[];
      };
    };
    assert.equal(report.schema, "metabench/report/v1");
    assert.equal(report.charts.cost_vs_completion.length, 1);
    assert.equal(report.charts.cost_vs_completion[0]!.suite, "diagnostics");
    assert.equal(report.charts.cost_vs_completion[0]!.task, "hello");
    assert.equal(report.charts.cost_vs_completion[0]!.completion, 100);
    assert.equal(report.charts.cost_vs_score.length, 1);
    assert.equal(report.charts.cost_vs_score[0]!.suite, "diagnostics");
    assert.equal(report.charts.cost_vs_score[0]!.task, "hello");
    assert.equal(report.charts.cost_vs_score[0]!.score, 100);

    const md = await readFile(join(reportDir, "report.md"), "utf8");
    assert.ok(md.includes("## Chart data"));
    assert.ok(md.includes("### Cost vs completion"));
  },
);
