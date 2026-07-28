import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, type ChildProcess } from "node:child_process";
import { chmod, cp, mkdir, mkdtemp, readdir, readFile, stat, writeFile } from "node:fs/promises";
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

function cliEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.METABENCH_KEEP_WORKSPACE;
  env.METABENCH_TEST_ECHO_ADAPTER = "1";
  return { ...env, ...overrides };
}

function runCli(args: string[]): Promise<CliResult> {
  return new Promise((resolveRun, rejectRun) => {
    execFile(
      process.execPath,
      [cliPath, ...args],
      { cwd: repoRoot, env: cliEnv(), timeout: 90_000, maxBuffer: 32 * 1024 * 1024 },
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

async function runCliWithSignal(
  args: string[],
  signal: NodeJS.Signals,
  markerPath: string,
  env: NodeJS.ProcessEnv = {},
): Promise<CliResult> {
  let child!: ChildProcess;
  const result = new Promise<CliResult>((resolveRun, rejectRun) => {
    child = execFile(
      process.execPath,
      [cliPath, ...args],
      { cwd: repoRoot, env: cliEnv(env), timeout: 90_000, maxBuffer: 32 * 1024 * 1024 },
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

  try {
    await waitForFile(markerPath, child);
    assert.equal(child.kill(signal), true, `failed to deliver ${signal} to CLI`);
    return await result;
  } catch (err) {
    child.kill("SIGKILL");
    await result.catch(() => undefined);
    throw err;
  }
}

async function waitForFile(path: string, child: ChildProcess, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if ((await stat(path)).isFile()) return;
    } catch {
      // The in-flight judge has not created the marker yet.
    }
    if (child.exitCode !== null) throw new Error(`CLI exited before creating ${path}`);
    await new Promise((resolveWait) => setTimeout(resolveWait, 25));
  }
  throw new Error(`timed out waiting for ${path}`);
}

async function hasDockerFixtureImage(): Promise<boolean> {
  const docker = await exec("docker", ["version"], { timeoutMs: 10_000 });
  if (docker.exitCode !== 0) return false;
  const image = await exec("docker", ["image", "inspect", "node:22-slim"], { timeoutMs: 10_000 });
  return image.exitCode === 0;
}

async function writeBenchmarksRoot(opts: { failingRespond?: boolean } = {}): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "metabench-e2e-bench-"));
  const benchmarksRoot = join(root, "benchmarks");
  const dir = join(benchmarksRoot, "smoke", "isolated");
  await mkdir(join(dir, "workspace"), { recursive: true });
  await mkdir(join(dir, "judge"), { recursive: true });
  await mkdir(join(dir, "reference", "text", "solution"), { recursive: true });
  await writeFile(join(dir, "prompt.md"), "Write hello to answer.txt.\n", "utf8");
  await writeFile(join(dir, "workspace", "seed.txt"), "seed\n", "utf8");
  await writeFile(join(dir, "reference", "text", "solution", "answer.txt"), "hello\n", "utf8");
  await writeFile(join(dir, "Dockerfile"), "FROM node:22-slim\n", "utf8");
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
      "const prepared = fs.existsSync('/metabench-prepare-marker');",
      "const ok = response.value === expected && prepared;",
      "fs.writeFileSync(process.env.METABENCH_OUT, JSON.stringify({",
      "  duration: 0,",
      "  completion: ok ? 1 : 0,",
      "  score: ok ? 100 : 0",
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
        suite: "smoke",
        id: "isolated",
        title: "Isolated smoke benchmark",
        language: "text",
        docker: {
          prepare: "test \"$(cat seed.txt)\" = seed && touch /metabench-prepare-marker",
        },
        output: { files: ["answer.txt"] },
        judge: {
          command:
            'export METABENCH_RESPONSES=/tmp/mb_responses.json; ( set -e; export METABENCH_OUT="$METABENCH_RESPONSES"; node judge/respond.js ) && ( set -e; node judge/judge.js )',
        },
      },
      null,
      2,
    ) + "\n",
    "utf8",
  );
  return benchmarksRoot;
}

async function writeSlowSignalBenchmark(benchmarksRoot: string, signalDir: string): Promise<string> {
  const source = join(benchmarksRoot, "smoke", "isolated");
  const dir = join(benchmarksRoot, "smoke", "slow");
  await cp(source, dir, { recursive: true });
  const manifestPath = join(dir, "benchmark.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as {
    id: string;
    title: string;
    docker: {
      mounts?: Array<{ host: string; container: string; readonly: boolean }>;
    };
    judge: { command: string };
  };
  manifest.id = "slow";
  manifest.title = "Slow isolated smoke benchmark";
  manifest.docker.mounts = [
    ...(manifest.docker.mounts ?? []),
    { host: signalDir, container: "/signal", readonly: false },
  ];
  manifest.judge.command = `touch /signal/started; sleep 2; ${manifest.judge.command}`;
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");
  return join(signalDir, "started");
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
        suite: "broken",
        id: "dockerfile",
        title: "Broken Dockerfile benchmark",
        language: "text",
        output: { files: ["answer.txt"] },
        judge: {
          command:
            'export METABENCH_RESPONSES=/tmp/mb_responses.json; ( set -e; export METABENCH_OUT="$METABENCH_RESPONSES"; node judge/respond.js ) && ( set -e; node judge/judge.js )',
        },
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
  correctness: { all_passed_count: number; completion: { mean: number } };
  run_cost: { exit_reasons: Record<string, number> };
  execution: { isolated: boolean };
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
    "--root-dir", dirname(benchmarksRoot),
    "run",
    "--harness", "echo",
    "--benchmark", "smoke/isolated",
    "--results-dir", resultsDir,
  ]);
  assert.equal(res.exitCode, 0, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
  assert.match(res.stdout, /Run summary/);
  assert.match(res.stdout, /Metric\s+Value/);

  const { summary } = await readSummary(resultsDir);
  assert.equal(summary.schema, "metabench/summary/v1");
  assert.equal(summary.repeats, 1);
  assert.equal(summary.correctness.all_passed_count, 1);
  assert.deepEqual(summary.run_cost.exit_reasons, { success: 1 });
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
    "--root-dir", dirname(benchmarksRoot),
    "run",
    "--harness", "echo",
    "--benchmark", "smoke/isolated",
    "--results-dir", resultsDir,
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
    "--root-dir", dirname(benchmarksRoot),
    "run",
    "--harness", "echo",
    "--benchmark", "smoke/isolated",
    "--results-dir", resultsDir,
  ]);
  assert.equal(res.exitCode, 0, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`);

  const { summary, dir } = await readSummary(resultsDir);
  assert.deepEqual(summary.run_cost.exit_reasons, { agent_error: 1 });
  assert.equal(summary.correctness.all_passed_count, 0);
  assert.equal(summary.correctness.completion.mean, 0);

  const repeatDir = join(dir, "0");
  const judge = JSON.parse(await readFile(join(repeatDir, "judge.json"), "utf8")) as {
    skipped_reason?: string;
  };
  assert.ok(judge.skipped_reason?.startsWith("grading failed"));
  await assert.rejects(stat(join(repeatDir, "workspace")), "workspace/ must not be preserved for scored agent errors");
});

test("e2e: matrix run writes a raw-results report the viewer derives from", { timeout: 100_000 }, async (t) => {
  if (!(await hasDockerFixtureImage())) {
    t.skip("Docker with local node:22-slim image is required for CLI e2e");
    return;
  }
  const benchmarksRoot = await writeBenchmarksRoot();
  const root = await mkdtemp(join(tmpdir(), "metabench-e2e-matrix-"));
  const resultsDir = join(root, "results");
  const reportDir = join(resultsDir, "report");
  const res = await runCli([
    "--root-dir", dirname(benchmarksRoot),
    "run",
    "--all",
    "--harness", "echo",
    "--benchmark", "smoke/isolated",
    "--results-dir", resultsDir,
  ]);
  assert.equal(res.exitCode, 0, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
  assert.match(res.stdout, /Metabench report/);
  assert.match(res.stdout, /Task\s+Harness\s+Model/);
  assert.match(res.stderr, /Run summary/);
  assert.match(res.stderr, /Metric\s+Value/);

  const report = JSON.parse(await readFile(join(reportDir, "report.json"), "utf8")) as {
    schema: string;
    charts?: unknown;
    entries?: unknown;
    results: {
      schema: string;
      benchmark: { suite: string; task: string };
      correctness: { completion: number; score?: number };
    }[];
  };
  assert.equal(report.schema, "metabench/report/v1");
  assert.equal(report.charts, undefined, "report.json must not embed charts; the viewer derives them from results");
  assert.equal(report.entries, undefined, "report.json must not embed derived summaries; it holds raw results");
  assert.equal(report.results.length, 1);
  assert.equal(report.results[0]!.schema, "metabench/result/v1");
  assert.equal(report.results[0]!.benchmark.suite, "smoke");
  assert.equal(report.results[0]!.benchmark.task, "isolated");
  assert.equal(report.results[0]!.correctness.completion, 1);
  assert.equal(report.results[0]!.correctness.score, 100);

  await assert.rejects(stat(join(reportDir, "report.md")), "report.md should not be written");

  const jsonReport = await runCli([
    "--json",
    "report",
    "merge",
    join(reportDir, "report.json"),
    "--out", join(root, "rerendered-report"),
  ]);
  assert.equal(jsonReport.exitCode, 0, `stdout:\n${jsonReport.stdout}\nstderr:\n${jsonReport.stderr}`);
  assert.doesNotMatch(jsonReport.stdout, /\x1B\[/);
  assert.doesNotMatch(jsonReport.stdout, /Metabench report/);
  const rendered = JSON.parse(jsonReport.stdout) as { schema: string; results: unknown[] };
  assert.equal(rendered.schema, "metabench/report/v1");
  assert.equal(rendered.results.length, 1);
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
  const reportDir = join(resultsDir, "report");
  const res = await runCli([
    "--json",
    "--root-dir", dirname(benchmarksRoot),
    "run",
    "--all",
    "--harness", "echo",
    "--benchmark", "smoke/isolated",
    "--benchmark", "broken/dockerfile",
    "--results-dir", resultsDir,
  ]);
  assert.equal(res.exitCode, 1, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
  assert.doesNotMatch(res.stdout, /\x1B\[/);

  const output = JSON.parse(res.stdout) as {
    ok: boolean;
    error: string;
    report: { schema: string; results: unknown[] };
    failures: Array<{ harness: string; benchmark: string; error: string }>;
  };
  assert.equal(output.ok, false);
  assert.match(output.error, /matrix completed with 1 failed combination/);
  assert.equal(output.report.schema, "metabench/report/v1");
  assert.equal(output.report.results.length, 1);
  assert.deepEqual(output.failures.map((failure) => `${failure.harness}:${failure.benchmark}`), [
    "echo:broken/dockerfile",
  ]);
  assert.match(output.failures[0]!.error, /docker/i);

  const persisted = JSON.parse(await readFile(join(reportDir, "report.json"), "utf8")) as {
    schema: string;
    results: unknown[];
  };
  assert.equal(persisted.schema, "metabench/report/v1");
  assert.equal(persisted.results.length, 1);
});

test("e2e: matrix run reports graceful SIGINT and SIGTERM received during the final combination", { timeout: 180_000 }, async (t) => {
  if (!(await hasDockerFixtureImage())) {
    t.skip("Docker with local node:22-slim image is required for CLI e2e");
    return;
  }

  for (const [signal, exitCode] of [["SIGINT", 130], ["SIGTERM", 143]] as const) {
    const benchmarksRoot = await writeBenchmarksRoot();
    const signalDir = await mkdtemp(join(tmpdir(), `metabench-e2e-${signal.toLowerCase()}-`));
    const markerPath = await writeSlowSignalBenchmark(benchmarksRoot, signalDir);
    const root = await mkdtemp(join(tmpdir(), "metabench-e2e-matrix-abort-"));
    const resultsDir = join(root, "results");
    const reportDir = join(resultsDir, "report");
    const res = await runCliWithSignal([
      "--json",
      "--root-dir", dirname(benchmarksRoot),
      "run",
      "--all",
      "--harness", "echo",
      "--benchmark", "smoke/isolated",
      "--benchmark", "smoke/slow",
      "--results-dir", resultsDir,
    ], signal, markerPath);

    assert.equal(res.exitCode, exitCode, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
    const output = JSON.parse(res.stdout) as {
      ok: boolean;
      error: string;
      report: { schema: string; results: unknown[] };
      failures: unknown[];
    };
    assert.equal(output.ok, false);
    assert.match(output.error, new RegExp(`aborted by ${signal}`));
    assert.equal(output.report.schema, "metabench/report/v1");
    assert.equal(output.report.results.length, 2);
    assert.deepEqual(output.failures, []);

    const persisted = JSON.parse(await readFile(join(reportDir, "report.json"), "utf8")) as {
      schema: string;
      results: unknown[];
    };
    assert.equal(persisted.schema, "metabench/report/v1");
    assert.equal(persisted.results.length, 2);
  }
});

test("e2e: single run --json reports a graceful signal received during its only repeat", { timeout: 100_000 }, async (t) => {
  if (!(await hasDockerFixtureImage())) {
    t.skip("Docker with local node:22-slim image is required for CLI e2e");
    return;
  }

  const benchmarksRoot = await writeBenchmarksRoot();
  const signalDir = await mkdtemp(join(tmpdir(), "metabench-e2e-single-sigint-"));
  const markerPath = await writeSlowSignalBenchmark(benchmarksRoot, signalDir);
  const resultsDir = await mkdtemp(join(tmpdir(), "metabench-e2e-single-abort-"));
  const res = await runCliWithSignal([
    "--json",
    "--root-dir", dirname(benchmarksRoot),
    "run",
    "--harness", "echo",
    "--benchmark", "smoke/slow",
    "--results-dir", resultsDir,
  ], "SIGINT", markerPath);

  assert.equal(res.exitCode, 130, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
  const output = JSON.parse(res.stdout) as {
    ok: boolean;
    error: string;
    summary: SummaryJson;
  };
  assert.equal(output.ok, false);
  assert.match(output.error, /run aborted by SIGINT/);
  assert.equal(output.summary.schema, "metabench/summary/v1");
  assert.equal(output.summary.repeats, 1);
});

test("e2e: a signal does not mask a post-run cleanup failure", { timeout: 100_000 }, async (t) => {
  if (!(await hasDockerFixtureImage())) {
    t.skip("Docker with local node:22-slim image is required for CLI e2e");
    return;
  }

  const benchmarksRoot = await writeBenchmarksRoot();
  const signalDir = await mkdtemp(join(tmpdir(), "metabench-e2e-cleanup-sigterm-"));
  const markerPath = await writeSlowSignalBenchmark(benchmarksRoot, signalDir);
  const resultsDir = await mkdtemp(join(tmpdir(), "metabench-e2e-cleanup-abort-"));
  const cleanupError = "synthetic echo credential cleanup failure";
  const res = await runCliWithSignal([
    "--json",
    "--root-dir", dirname(benchmarksRoot),
    "run",
    "--harness", "echo",
    "--benchmark", "smoke/slow",
    "--results-dir", resultsDir,
  ], "SIGTERM", markerPath, {
    METABENCH_TEST_ECHO_DISPOSE_ERROR: cleanupError,
  });

  assert.equal(res.exitCode, 1, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
  const output = JSON.parse(res.stdout) as { ok: boolean; error: string };
  assert.equal(output.ok, false);
  assert.match(output.error, /harness credential-home cleanup failed/);
  assert.match(output.error, new RegExp(cleanupError));
  assert.doesNotMatch(output.error, /aborted by SIGTERM/);
});
