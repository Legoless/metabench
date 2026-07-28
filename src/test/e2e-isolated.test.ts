import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { chmod, cp, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { recoverStaleDockerArtifacts } from "../runner/docker.js";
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
  signal?: NodeJS.Signals;
}

function cliEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.METABENCH_KEEP_WORKSPACE;
  env.METABENCH_TEST_ECHO_ADAPTER = "1";
  return { ...env, ...overrides };
}

function runCli(args: string[], env: NodeJS.ProcessEnv = {}): Promise<CliResult> {
  return new Promise((resolveRun, rejectRun) => {
    execFile(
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
}

function startCli(
  args: string[],
  env: NodeJS.ProcessEnv = {},
  detached = false,
): { child: ChildProcess; result: Promise<CliResult> } {
  const child = spawn(
    process.execPath,
    [cliPath, ...args],
    {
      cwd: repoRoot,
      env: cliEnv(env),
      detached,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let stdout = "";
  let stderr = "";
  child.stdout!.setEncoding("utf8");
  child.stderr!.setEncoding("utf8");
  child.stdout!.on("data", (chunk: string) => { stdout += chunk; });
  child.stderr!.on("data", (chunk: string) => { stderr += chunk; });
  const result = new Promise<CliResult>((resolveRun, rejectRun) => {
    const timeout = setTimeout(() => {
      if (detached && process.platform !== "win32") signalCli(child, "SIGKILL");
      else child.kill("SIGKILL");
      rejectRun(new Error(`CLI timed out\nstderr:\n${stderr}`));
    }, 90_000);
    child.once("error", (err) => {
      clearTimeout(timeout);
      rejectRun(new Error(`CLI did not launch: ${err.message}`));
    });
    child.once("close", (code, signal) => {
      clearTimeout(timeout);
      resolveRun({ exitCode: code ?? 1, stdout, stderr, ...(signal ? { signal } : {}) });
    });
  });
  return { child, result };
}

async function runCliWithSignal(
  args: string[],
  signal: NodeJS.Signals,
  markerPath: string,
  env: NodeJS.ProcessEnv = {},
): Promise<CliResult> {
  const { child, result } = startCli(args, env, process.platform !== "win32");

  try {
    await waitForFile(markerPath, child);
    assert.equal(signalCli(child, signal), true, `failed to deliver ${signal} to CLI process group`);
    return await result;
  } catch (err) {
    signalCli(child, "SIGKILL");
    await result.catch(() => undefined);
    throw err;
  }
}

function signalCli(child: ChildProcess, signal: NodeJS.Signals): boolean {
  if (process.platform === "win32") return child.kill(signal);
  if (!child.pid) return false;
  try {
    process.kill(-child.pid, signal);
    return true;
  } catch {
    return false;
  }
}

async function waitForFile(path: string, child: ChildProcess, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if ((await stat(path)).isFile()) return;
    } catch {
      // The in-flight judge has not created the marker yet.
    }
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`CLI exited before creating ${path}`);
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 25));
  }
  throw new Error(`timed out waiting for ${path}`);
}

interface RecoveryArtifact {
  kind: "container" | "image" | "network" | "path";
  ref: string;
  action: "keep" | "remove" | "stop";
}

async function waitForCrashArtifacts(
  directory: string,
  child: ChildProcess,
): Promise<{
  journalPath: string;
  secretDir: string;
  container: string;
  imageRefs: string[];
}> {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    for (const name of await readdir(directory).catch(() => [])) {
      if (!/^\d+-[a-f0-9]+\.json$/.test(name)) continue;
      const journalPath = join(directory, name);
      try {
        const journal = JSON.parse(await readFile(journalPath, "utf8")) as {
          pid: number;
          artifacts: RecoveryArtifact[];
        };
        if (journal.pid !== child.pid) continue;
        const secretDir = journal.artifacts.find(
          (artifact) => artifact.kind === "path" && basename(artifact.ref).startsWith("metabench-harness-env-"),
        )?.ref;
        const container = journal.artifacts.find(
          (artifact) => artifact.kind === "container" && artifact.ref.startsWith("metabench-harness-"),
        )?.ref;
        const imageRefs = journal.artifacts
          .filter((artifact) => artifact.kind === "image" && artifact.action === "remove")
          .map((artifact) => artifact.ref);
        if (
          !secretDir ||
          !container ||
          !imageRefs.some((ref) => ref.startsWith("metabench-agent-workspace-"))
        ) {
          continue;
        }
        const running = await exec(
          "docker",
          ["inspect", "--format", "{{.State.Running}}", container],
          { timeoutMs: 10_000 },
        );
        if (running.exitCode === 0 && running.stdout.trim() === "true") {
          return { journalPath, secretDir, container, imageRefs };
        }
      } catch {
        // Journals are replaced atomically while the run creates artifacts.
      }
    }
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error("CLI exited before its crash-recovery artifacts were live");
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 25));
  }
  throw new Error("timed out waiting for live crash-recovery artifacts");
}

async function recoverJournalDirectory(directory: string): Promise<void> {
  const previous = process.env.METABENCH_CLEANUP_JOURNAL_DIR;
  process.env.METABENCH_CLEANUP_JOURNAL_DIR = directory;
  try {
    await recoverStaleDockerArtifacts();
  } finally {
    if (previous === undefined) delete process.env.METABENCH_CLEANUP_JOURNAL_DIR;
    else process.env.METABENCH_CLEANUP_JOURNAL_DIR = previous;
  }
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
      report: { schema: string; results: Array<{ correctness: { completion: number } }> };
      failures: unknown[];
    };
    assert.equal(output.ok, false);
    assert.match(output.error, new RegExp(`aborted by ${signal}`));
    assert.equal(output.report.schema, "metabench/report/v1");
    assert.equal(output.report.results.length, 2);
    assert.deepEqual(
      output.report.results.map((result) => result.correctness.completion),
      [1, 1],
      "the foreground signal must not turn the in-flight judge into a scored failure",
    );
    assert.deepEqual(output.failures, []);

    const persisted = JSON.parse(await readFile(join(reportDir, "report.json"), "utf8")) as {
      schema: string;
      results: Array<{ correctness: { completion: number } }>;
    };
    assert.equal(persisted.schema, "metabench/report/v1");
    assert.equal(persisted.results.length, 2);
    assert.deepEqual(
      persisted.results.map((result) => result.correctness.completion),
      [1, 1],
    );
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
  assert.equal(
    output.summary.correctness.completion.mean,
    1,
    "the foreground signal must not turn the in-flight judge into a scored failure",
  );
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

test("e2e: the next run reaps artifacts left by a real SIGKILL", { timeout: 180_000 }, async (t) => {
  if (process.platform === "win32" || !(await hasDockerFixtureImage())) {
    t.skip("POSIX and Docker with the local node:22-slim image are required for crash recovery");
    return;
  }

  const benchmarksRoot = await writeBenchmarksRoot();
  const home = dirname(benchmarksRoot);
  const suffix = `${process.pid}-${Date.now().toString(36)}`;
  const suite = `recovery-${suffix}`;
  const task = "sigkill";
  const benchmarkDir = join(benchmarksRoot, suite, task);
  await mkdir(dirname(benchmarkDir), { recursive: true });
  await cp(join(benchmarksRoot, "smoke", "isolated"), benchmarkDir, { recursive: true });
  const harnessName = `recovery-${suffix}`;
  const harnessDir = join(home, "harnesses", harnessName);
  await mkdir(harnessDir, { recursive: true });
  await writeFile(
    join(harnessDir, "harness.json"),
    JSON.stringify({
      name: harnessName,
      type: "custom",
      model: "recovery-probe",
      version: "test",
      dockerfile: "Dockerfile",
      command: ["sh", "-c", "sleep 600"],
      authEnv: ["METABENCH_E2E_API_KEY"],
    }, null, 2) + "\n",
    "utf8",
  );
  await writeFile(
    join(harnessDir, "Dockerfile"),
    "ARG BASE_IMAGE\nFROM ${BASE_IMAGE}\n",
    "utf8",
  );

  const manifestPath = join(benchmarkDir, "benchmark.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as Record<string, unknown>;
  manifest.suite = suite;
  manifest.id = task;
  manifest.network = { mode: "open" };
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");

  const journalDir = await mkdtemp(join(tmpdir(), "metabench-cleanup-e2e-"));
  const resultRoot = await mkdtemp(join(tmpdir(), "metabench-crash-results-"));
  const secret = `metabench-e2e-secret-${suffix}`;
  const env = {
    METABENCH_CLEANUP_JOURNAL_DIR: journalDir,
    METABENCH_E2E_API_KEY: secret,
  };
  let active: ReturnType<typeof startCli> | undefined;
  let artifacts: Awaited<ReturnType<typeof waitForCrashArtifacts>> | undefined;
  try {
    active = startCli([
      "--root-dir", home,
      "run",
      "--cleanup", "full",
      "--harness", harnessName,
      "--benchmark", `${suite}/${task}`,
      "--results-dir", join(resultRoot, "crashed"),
    ], env);
    artifacts = await waitForCrashArtifacts(journalDir, active.child);
    assert.match(await readFile(join(artifacts.secretDir, "env"), "utf8"), new RegExp(secret));

    assert.equal(active.child.kill("SIGKILL"), true, "failed to SIGKILL the Metabench CLI");
    const killed = await active.result;
    assert.equal(killed.signal, "SIGKILL", `stdout:\n${killed.stdout}\nstderr:\n${killed.stderr}`);

    const recovered = await runCli([
      "--root-dir", home,
      "run",
      "--cleanup", "full",
      "--harness", "echo",
      "--benchmark", `${suite}/${task}`,
      "--results-dir", join(resultRoot, "recovered"),
    ], { METABENCH_CLEANUP_JOURNAL_DIR: journalDir });
    assert.equal(recovered.exitCode, 0, `stdout:\n${recovered.stdout}\nstderr:\n${recovered.stderr}`);
    assert.match(recovered.stderr, /cleanup recovery: removed=[1-9]\d* deferred=0/);

    await assert.rejects(stat(artifacts.journalPath), /ENOENT/);
    await assert.rejects(stat(artifacts.secretDir), /ENOENT/);
    assert.notEqual(
      (await exec("docker", ["container", "inspect", artifacts.container], { timeoutMs: 10_000 })).exitCode,
      0,
    );
    for (const ref of artifacts.imageRefs) {
      assert.notEqual(
        (await exec("docker", ["image", "inspect", ref], { timeoutMs: 10_000 })).exitCode,
        0,
        ref,
      );
    }
  } finally {
    if (active?.child.exitCode === null && active.child.signalCode === null) {
      active.child.kill("SIGKILL");
      await active.result.catch(() => undefined);
    }
    let recoveryError: unknown;
    try {
      await recoverJournalDirectory(journalDir);
    } catch (error) {
      recoveryError = error;
    }
    if (artifacts) {
      await exec("docker", ["rm", "-f", artifacts.container], { timeoutMs: 30_000 });
      for (const ref of [...artifacts.imageRefs].reverse()) {
        await exec("docker", ["rmi", "-f", ref], { timeoutMs: 30_000 });
      }
      await rm(artifacts.secretDir, { recursive: true, force: true });
    }
    await rm(home, { recursive: true, force: true });
    await rm(resultRoot, { recursive: true, force: true });
    await rm(journalDir, { recursive: true, force: true });
    if (recoveryError) throw recoveryError;
  }
});
