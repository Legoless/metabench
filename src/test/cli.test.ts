import { parseRepeats } from "../cli.js";
import { listAdapters } from "../adapters/registry.js";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp as makeTempDir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const cliPath = join(repoRoot, "bin", "metabench.js");

// CLI subprocesses inherit this env and mostly run with cwd = repo root: drop
// host METABENCH_* knobs and point the .env loader at a file that never exists.
// METABENCH_TEST_ECHO_ADAPTER stays: cli.js was already imported (hoisted) with
// it, so the in-process registry and the subprocesses must keep agreeing.
for (const key of Object.keys(process.env)) {
  if (key.startsWith("METABENCH_") && key !== "METABENCH_TEST_ECHO_ADAPTER") delete process.env[key];
}
process.env.METABENCH_ENV_FILE = join(tmpdir(), `metabench-no-dotenv-${process.pid}`, ".env");

// Every temp dir this file creates is removed once its tests finish.
const tempDirs: string[] = [];
async function mkdtemp(prefix: string): Promise<string> {
  const dir = await makeTempDir(prefix);
  tempDirs.push(dir);
  return dir;
}
after(() => Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true }))));

interface CliResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

function runCli(args: string[], env: NodeJS.ProcessEnv, cwd: string = repoRoot): Promise<CliResult> {
  return new Promise((resolveRun, rejectRun) => {
    execFile(
      process.execPath,
      [cliPath, ...args],
      { cwd, env, timeout: 10_000 },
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

test("CLI loads METABENCH_ENV_FILE without printing loaded variable names", async () => {
  const dir = await mkdtemp(join(tmpdir(), "metabench-cli-env-"));
  const envFile = join(dir, ".env");
  await writeFile(envFile, "MB_CLI_DOTENV_SILENCE=loaded\n", "utf8");

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    METABENCH_ENV_FILE: envFile,
  };
  delete env.MB_CLI_DOTENV_SILENCE;

  const res = await runCli(["--version"], env);
  assert.equal(res.exitCode, 0, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
  assert.match(res.stdout, /^0\.1\.0\n$/);
  assert.equal(res.stderr, "");
});

test("CLI loads .env from the invocation directory", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-cli-cwd-env-"));
  const home = join(root, "home");
  const profileDir = join(home, "harnesses", "from-cwd-dotenv");
  try {
    await mkdir(profileDir, { recursive: true });
    await writeFile(join(root, ".env"), `METABENCH_HOME=${home}\n`, "utf8");
    await writeFile(
      join(profileDir, "harness.json"),
      JSON.stringify({ name: "from-cwd-dotenv", type: "codex" }),
      "utf8",
    );
    const env = { ...process.env };
    delete env.METABENCH_HOME;
    delete env.METABENCH_ENV_FILE;
    const res = await runCli(["--json", "harness", "list"], env, root);
    assert.equal(res.exitCode, 0, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
    const profiles = JSON.parse(res.stdout) as Array<{ name: string }>;
    assert.ok(profiles.some((profile) => profile.name === "from-cwd-dotenv"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("run --skip-judge and grade are documented, and the two judge modes cannot combine", async () => {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.FORCE_COLOR;
  delete env.CLICOLOR;
  delete env.CLICOLOR_FORCE;
  const run = await runCli(["run", "--help"], env);
  const grade = await runCli(["grade", "--help"], env);
  const rejected = await runCli([
    "run", "--skip-judge", "--verify-judge",
    "--harness", "echo",
    "--benchmark", "examples/sha256-node",
  ], env);
  assert.equal(run.exitCode, 0, run.stderr);
  assert.match(run.stdout, /--skip-judge/);
  assert.equal(grade.exitCode, 0, grade.stderr);
  assert.match(grade.stdout, /results-dir/);
  assert.equal(rejected.exitCode, 1);
  assert.match(rejected.stderr, /--skip-judge cannot be combined with --verify-judge/);
});

test("top-level help omits redundant and internal commands", async () => {
  const res = await runCli(["--help"], { ...process.env });

  assert.equal(res.exitCode, 0, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
  assert.match(res.stdout, /^\s+report\b/m);
  assert.match(res.stdout, /^\s+benchmark\b/m);
  assert.match(res.stdout, /^\s+harness\b/m);
  assert.match(res.stdout, /--json\b/);
  assert.doesNotMatch(res.stdout, /^\s+view\b/m);
  assert.doesNotMatch(res.stdout, /^\s+view-report\b/m);
  assert.doesNotMatch(res.stdout, /^\s+refresh-fixtures\b/m);
  assert.doesNotMatch(res.stdout, /^\s+list\b/m);
  assert.doesNotMatch(res.stdout, /^\s+validate\b/m);
});

test("--json wraps commander help and version output", async () => {
  const cases: Array<{ args: string[]; expected: RegExp }> = [
    { args: ["--json", "--help"], expected: /Usage: metabench/ },
    { args: ["--json", "--version"], expected: /^0\.1\.0\n$/ },
    { args: ["--json", "benchmark", "--help"], expected: /Usage: metabench benchmark/ },
    { args: ["--json", "benchmark", "view", "--help"], expected: /Usage: metabench benchmark view/ },
    { args: ["--json", "help"], expected: /Usage: metabench/ },
    { args: ["--json", "help", "benchmark"], expected: /Usage: metabench benchmark/ },
    { args: ["--json", "help", "run"], expected: /Usage: metabench run/ },
    { args: ["--json", "help", "report"], expected: /Usage: metabench report/ },
    { args: ["--json", "report", "merge", "--help"], expected: /Usage: metabench report merge/ },
    { args: ["--json", "report", "view", "--help"], expected: /Usage: metabench report view/ },
    { args: ["--json", "report", "consumption", "--help"], expected: /Usage: metabench report consumption/ },
    { args: ["--json", "help", "harness"], expected: /Usage: metabench harness/ },
  ];

  for (const { args, expected } of cases) {
    const res = await runCli(args, { ...process.env });
    assert.equal(res.exitCode, 0, `${args.join(" ")}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
    assert.equal(res.stderr, "");
    assert.doesNotMatch(res.stdout, /\x1B\[/);
    const output = JSON.parse(res.stdout) as { ok: boolean; output?: string };
    assert.equal(output.ok, true);
    assert.match(output.output ?? "", expected);
  }
});

test("benchmark and harness expose grouped subcommands", async () => {
  const benchmark = await runCli(["benchmark", "--help"], { ...process.env });
  const harness = await runCli(["harness", "--help"], { ...process.env });

  assert.equal(benchmark.exitCode, 0, `stdout:\n${benchmark.stdout}\nstderr:\n${benchmark.stderr}`);
  assert.equal(harness.exitCode, 0, `stdout:\n${harness.stdout}\nstderr:\n${harness.stderr}`);
  assert.match(benchmark.stdout, /^\s+list\b/m);
  assert.match(benchmark.stdout, /^\s+view\b/m);
  assert.match(benchmark.stdout, /^\s+validate\b/m);
  assert.match(benchmark.stdout, /^\s+install-skill\b/m);
  assert.match(harness.stdout, /^\s+create\b/m);
  assert.match(harness.stdout, /^\s+list\b/m);
  assert.match(harness.stdout, /^\s+remove\b/m);
  assert.match(harness.stdout, /^\s+validate\b/m);
});

test("benchmark install-skill copies the bundled skill into --dest", async () => {
  const dir = await mkdtemp(join(tmpdir(), "metabench-install-skill-"));
  const dest = join(dir, "skills");

  const res = await runCli(["--json", "benchmark", "install-skill", "--dest", dest], { ...process.env });

  assert.equal(res.exitCode, 0, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
  const output = JSON.parse(res.stdout) as { ok: boolean; skill?: string; dest?: string };
  assert.equal(output.ok, true);
  assert.equal(output.skill, "create-benchmark");
  assert.equal(output.dest, join(dest, "create-benchmark"));

  const installed = await readFile(join(dest, "create-benchmark", "SKILL.md"), "utf8");
  assert.match(installed, /name:\s*create-benchmark/);
});

test("harness install-skill copies both bundled harness skills into --dest", async () => {
  const dir = await mkdtemp(join(tmpdir(), "metabench-install-harness-skill-"));
  const dest = join(dir, "skills");

  const res = await runCli(["--json", "harness", "install-skill", "--dest", dest], { ...process.env });

  assert.equal(res.exitCode, 0, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
  const output = JSON.parse(res.stdout) as Array<{ ok: boolean; skill?: string; dest?: string }>;
  assert.deepEqual(
    output.map((entry) => [entry.ok, entry.skill, entry.dest]),
    [
      [true, "create-custom-harness", join(dest, "create-custom-harness")],
      [true, "create-harness-config", join(dest, "create-harness-config")],
    ],
  );

  for (const skill of ["create-custom-harness", "create-harness-config"]) {
    const installed = await readFile(join(dest, skill, "SKILL.md"), "utf8");
    assert.match(installed, new RegExp(`name:\\s*${skill}`));
  }
});

test("harness create owns creation-only options", async () => {
  const harness = await runCli(["harness", "--help"], { ...process.env });
  const list = await runCli(["harness", "list", "--help"], { ...process.env });
  const create = await runCli(["harness", "create", "--help"], { ...process.env });

  assert.equal(harness.exitCode, 0, `stdout:\n${harness.stdout}\nstderr:\n${harness.stderr}`);
  assert.equal(list.exitCode, 0, `stdout:\n${list.stdout}\nstderr:\n${list.stderr}`);
  assert.equal(create.exitCode, 0, `stdout:\n${create.stdout}\nstderr:\n${create.stderr}`);
  assert.doesNotMatch(harness.stdout, /--model\b/);
  assert.doesNotMatch(harness.stdout, /--skill\b/);
  assert.doesNotMatch(list.stdout, /--model\b/);
  assert.doesNotMatch(list.stdout, /--skill\b/);
  assert.match(create.stdout, /--model\b/);
  assert.match(create.stdout, /--skill\b/);
  assert.match(create.stdout, /--plugin\b/);
});

test("--json emits parseable errors for invalid command usage", async () => {
  const cases: string[][] = [
    ["--json", "--not-a-real-option"],
    ["--json", "run"],
    ["--json", "harness"],
    ["--json", "benchmark"],
    ["--json", "harness", "--show", "missing-profile"],
    ["--json", "harness", "create"],
    ["--json", "report"],
    ["--json", "report", "merge"],
    ["--json", "report", "view"],
    ["--json", "report", "consumption"],
  ];

  for (const args of cases) {
    const res = await runCli(args, { ...process.env });
    assert.equal(res.exitCode, 1, `${args.join(" ")}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
    assert.doesNotMatch(res.stdout, /\x1B\[/);
    const output = JSON.parse(res.stdout) as { ok: boolean; error?: string };
    assert.equal(output.ok, false);
    assert.equal(typeof output.error, "string");
    assert.ok((output.error ?? "").length > 0);
  }
});

test("report view serves a report directory", async () => {
  const dir = await mkdtemp(join(tmpdir(), "metabench-view-cli-"));
  const reportDir = join(dir, "report");
  await mkdir(reportDir, { recursive: true });
  await writeFile(
    join(reportDir, "report.json"),
    JSON.stringify(
      {
        schema: "metabench/report/v1",
        generated_at: "2026-01-01T00:00:00.000Z",
        results: [],
      },
      null,
      2,
    ) + "\n",
    "utf8",
  );
  // A failed repeat preserves the agent's workspace next to its run.json; a
  // report.json the agent planted there must not be read as a result.
  const repeatDir = join(reportDir, "run-1", "examples", "sha256-node", "0");
  await mkdir(join(repeatDir, "workspace", "work"), { recursive: true });
  await writeFile(join(repeatDir, "run.json"), "{}\n", "utf8");
  await writeFile(
    join(repeatDir, "workspace", "work", "report.json"),
    JSON.stringify({
      schema: "metabench/report/v1",
      generated_at: "2026-01-01T00:00:00.000Z",
      results: [sampleResult("forged", "2026-01-01T00:00:00.000Z")],
    }),
    "utf8",
  );

  const child = spawn(process.execPath, [cliPath, "--json", "report", "view", reportDir], {
    cwd: repoRoot,
    env: { ...process.env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  let settled = false;
  const ready = new Promise<{ ok: boolean; url: string; entries: number }>((resolveReady, rejectReady) => {
    const timer = setTimeout(() => rejectReady(new Error(`timed out waiting for view URL\nstdout:\n${stdout}\nstderr:\n${stderr}`)), 10_000);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      if (settled) return;
      try {
        const parsed = JSON.parse(stdout) as { ok: boolean; url: string; entries: number };
        settled = true;
        clearTimeout(timer);
        resolveReady(parsed);
      } catch {
      }
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("exit", (code) => {
      if (!settled) {
        clearTimeout(timer);
        rejectReady(new Error(`view exited before serving, code=${code}\nstdout:\n${stdout}\nstderr:\n${stderr}`));
      }
    });
  });

  try {
    const output = await ready;
    assert.equal(output.ok, true);
    assert.equal(output.entries, 0);
    assert.match(output.url, /^http:\/\/127\.0\.0\.1:\d+\/$/);
    const res = await fetch(output.url);
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /^<!doctype html>/);
    assert.match(html, /id="embedded-report"/);
    assert.match(html, /metabench\/report\/v1/);
    // DNS-rebinding guard: a foreign Host header must not read the report.
    const hostileStatus = await new Promise<number>((resolveStatus, rejectStatus) => {
      const req = httpRequest(new URL("/report.json", output.url), { headers: { host: "attacker.example" } }, (res) => {
        res.resume();
        resolveStatus(res.statusCode ?? 0);
      });
      req.once("error", rejectStatus);
      req.end();
    });
    assert.equal(hostileStatus, 421);
  } finally {
    if (child.exitCode === null) {
      child.kill("SIGTERM");
      await once(child, "exit").catch(() => undefined);
    }
  }
});

test("benchmark view serves discovered benchmarks", async () => {
  const dir = await mkdtemp(join(tmpdir(), "metabench-benchmark-view-cli-"));
  const home = join(dir, "home");
  const benchmarkDir = join(home, "benchmarks", "local", "viewer");
  await mkdir(benchmarkDir, { recursive: true });
  await writeFile(
    join(benchmarkDir, "benchmark.json"),
    JSON.stringify(
      {
        suite: "local",
        id: "viewer",
        title: "Local viewer benchmark",
        description: "A benchmark discovered at runtime.",
        language: "typescript",
        output: { files: ["answer.ts"] },
      },
      null,
      2,
    ) + "\n",
    "utf8",
  );
  await writeFile(join(benchmarkDir, "prompt.md"), "# Runtime prompt\n", "utf8");
  await writeFile(join(benchmarkDir, "preview.png"), Buffer.alloc(8 * 1024 * 1024));

  const child = spawn(process.execPath, [cliPath, "--json", "--root-dir", home, "benchmark", "view"], {
    cwd: dir,
    env: process.env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  let settled = false;
  const ready = new Promise<{ ok: boolean; url: string; benchmarks: number }>((resolveReady, rejectReady) => {
    const timer = setTimeout(
      () => rejectReady(new Error(`timed out waiting for benchmark view URL\nstdout:\n${stdout}\nstderr:\n${stderr}`)),
      10_000,
    );
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      if (settled) return;
      try {
        const parsed = JSON.parse(stdout) as { ok: boolean; url: string; benchmarks: number };
        settled = true;
        clearTimeout(timer);
        resolveReady(parsed);
      } catch {
      }
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("exit", (code) => {
      if (!settled) {
        clearTimeout(timer);
        rejectReady(new Error(`benchmark view exited before serving, code=${code}\nstdout:\n${stdout}\nstderr:\n${stderr}`));
      }
    });
  });

  let heldAsset: Response | undefined;
  try {
    const output = await ready;
    assert.equal(output.ok, true);
    assert.equal(output.benchmarks, 1);
    assert.match(output.url, /^http:\/\/127\.0\.0\.1:\d+\/$/);
    const res = await fetch(output.url);
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /^<!doctype html>/);
    assert.match(html, /local\/viewer/);
    assert.match(html, /Local viewer benchmark/);
    assert.match(html, /Runtime prompt/);
    assert.match(html, /metabench run --harness codex --benchmark local\/viewer/);
    assert.doesNotMatch(html, /examples\/sha256-node/);
    const hostileStatus = await new Promise<number>((resolveStatus, rejectStatus) => {
      const req = httpRequest(output.url, { headers: { host: "attacker.example" } }, (res) => {
        res.resume();
        resolveStatus(res.statusCode ?? 0);
      });
      req.once("error", rejectStatus);
      req.end();
    });
    assert.equal(hostileStatus, 421);

    heldAsset = await fetch(new URL("/asset/0", output.url));
    assert.equal(heldAsset.status, 200);
    assert.equal(heldAsset.headers.get("content-length"), String(8 * 1024 * 1024));
    assert.equal(heldAsset.headers.get("accept-ranges"), "bytes");
    const ranged = await fetch(new URL("/asset/0", output.url), { headers: { range: "bytes=0-3" } });
    assert.equal(ranged.status, 206);
    assert.equal(ranged.headers.get("content-range"), `bytes 0-3/${8 * 1024 * 1024}`);
    assert.equal((await ranged.arrayBuffer()).byteLength, 4);
    const exited = once(child, "exit", { signal: AbortSignal.timeout(2_000) });
    child.kill("SIGTERM");
    await exited;
  } finally {
    await heldAsset?.body?.cancel().catch(() => undefined);
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await once(child, "exit").catch(() => undefined);
    }
    await rm(dir, { recursive: true, force: true });
  }
});

test("human commander parse errors stay concise", async () => {
  const res = await runCli(["--not-a-real-option"], { ...process.env });

  assert.equal(res.exitCode, 1, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
  assert.equal(res.stdout, "");
  assert.match(res.stderr, /^\[metabench\] error: unknown option '--not-a-real-option'/);
  assert.doesNotMatch(res.stderr, /CommanderError/);
  assert.doesNotMatch(res.stderr, /node_modules/);
});

test("--json wraps unexpected action errors from the executable shim", async () => {
  const res = await runCli(
    ["--json", "run", "--harness", "echo", "--benchmark", "missing/benchmark"],
    { ...process.env },
  );

  assert.equal(res.exitCode, 1, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
  assert.doesNotMatch(res.stdout, /\x1B\[/);
  const output = JSON.parse(res.stdout) as { ok: boolean; error?: string };
  assert.equal(output.ok, false);
  assert.match(output.error ?? "", /missing\/benchmark/);
});

test("--json wraps executable import failures", async () => {
  const dir = await mkdtemp(join(tmpdir(), "metabench-cli-import-failure-"));
  const binDir = join(dir, "bin");
  await mkdir(binDir, { recursive: true });
  await writeFile(join(dir, "package.json"), JSON.stringify({ type: "module" }), "utf8");
  const copiedShim = join(binDir, "metabench.js");
  await writeFile(copiedShim, await readFile(cliPath, "utf8"), "utf8");

  const res = await new Promise<CliResult>((resolveRun, rejectRun) => {
    execFile(process.execPath, [copiedShim, "--json", "--version"], { cwd: dir, timeout: 10_000 }, (err, stdout, stderr) => {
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
    });
  });

  assert.equal(res.exitCode, 1, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
  assert.equal(res.stderr, "");
  assert.doesNotMatch(res.stdout, /\x1B\[/);
  const output = JSON.parse(res.stdout) as { ok: boolean; error?: string };
  assert.equal(output.ok, false);
  assert.match(output.error ?? "", /dist\/cli\.js/);
  assert.match(output.error ?? "", /npm run build/);
});

test("report merge and consumption fail on a missing path instead of writing an empty report", async () => {
  const dir = await mkdtemp(join(tmpdir(), "metabench-cli-missing-path-"));
  const missing = join(dir, "typo");
  try {
    for (const args of [
      ["report", "merge", missing, "--out", join(dir, "out")],
      ["report", "consumption", missing],
    ]) {
      const res = await runCli(args, { ...process.env });
      assert.equal(res.exitCode, 1, `${args.join(" ")}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
      assert.match(res.stderr, /path not found: .*typo/);
    }
    await assert.rejects(readFile(join(dir, "out", "report.json"), "utf8"));
    await assert.rejects(stat(missing), /ENOENT/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("human errors print the [metabench] prefix once", async () => {
  const dir = await mkdtemp(join(tmpdir(), "metabench-cli-prefix-"));
  try {
    const res = await runCli(["--root-dir", dir, "harness", "create", "myc", "--type", "custom"], { ...process.env });
    assert.equal(res.exitCode, 1, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
    assert.match(res.stderr, /a custom harness is authored as a bundle/);
    assert.doesNotMatch(res.stderr, /\[metabench\][^\n]*\[metabench\]/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("run checks Docker before writing plan.json or the results dir", async () => {
  const dir = await mkdtemp(join(tmpdir(), "metabench-cli-no-docker-"));
  const results = join(dir, "results");
  try {
    const res = await runCli(
      ["--json", "run", "--harness", "codex", "--benchmark", "examples/sha256-node", "--results-dir", results],
      { ...process.env, DOCKER_HOST: `unix://${join(dir, "missing-docker.sock")}` },
    );
    assert.equal(res.exitCode, 1, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
    const output = JSON.parse(res.stdout) as { ok: boolean; error?: string };
    assert.equal(output.ok, false);
    assert.match(output.error ?? "", /Docker/);
    await assert.rejects(stat(results), /ENOENT/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// Repeats were hardcoded to 1, which made every published number a single draw
// of a stochastic agent and left stddev/cv structurally zero.
test("parseRepeats accepts a bounded whole number and rejects the rest", () => {
  assert.equal(parseRepeats(undefined), 1);
  assert.equal(parseRepeats("1"), 1);
  assert.equal(parseRepeats("5"), 5);
  assert.equal(parseRepeats(" 10 "), 10);
  assert.equal(parseRepeats("100"), 100);
  // A typo must not silently commit to hundreds of paid agent runs.
  assert.equal(parseRepeats("0"), undefined);
  assert.equal(parseRepeats("-3"), undefined);
  assert.equal(parseRepeats("101"), undefined);
  assert.equal(parseRepeats("2.5"), undefined);
  assert.equal(parseRepeats("many"), undefined);
  assert.equal(parseRepeats(""), undefined);
});

test("run --dry-run writes plan.json and report consumption buckets it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "metabench-plan-cli-"));
  const planOut = join(dir, "report");
  const history = join(dir, "prior", "report.json");
  await mkdir(join(dir, "prior"), { recursive: true });
  await writeFile(
    history,
    JSON.stringify({
      schema: "metabench/report/v1",
      generated_at: "2026-06-01T00:00:00.000Z",
      results: [{
        schema: "metabench/result/v1",
        run_id: "hist-1",
        repeat_index: 0,
        timestamp: "2026-06-01T00:00:00.000Z",
        metabench: { version: "0.1.0" },
        host: { os: "linux", arch: "arm64", cpu: "test", cores: 8 },
        benchmark: {
          suite: "examples",
          task: "sha256-node",
          instruction: "default",
          manifest_sha: "0".repeat(64),
          content_sha: "1".repeat(64),
        },
        harness: { name: "claude-code", version: "1.0.0", model: "claude-fable-5-1" },
        execution: { isolated: true },
        run_cost: {
          wall_clock_seconds: 90,
          adapter_reported_wall_clock_seconds: 90,
          tokens_in: 2000,
          tokens_out: 400,
          cache_read_tokens: 0,
          cache_creation_tokens: 0,
          cost_usd: 0.2,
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
        correctness: { completion: 1, missing_required_files: [] },
        artifacts: { judge: "judge.json" },
      }],
    }),
    "utf8",
  );

  const dry = await runCli(
    [
      "--json", "run", "--dry-run",
      "--harness", "claude-code",
      "--benchmark", "examples/sha256-node",
      "--repeats", "2",
      "--history", history,
      "--plan-start", "2026-06-15T10:00:00Z",
      "--plan-out", planOut,
      "--results-dir", join(dir, "results"),
    ],
    { ...process.env },
  );
  assert.equal(dry.exitCode, 0, `stdout:\n${dry.stdout}\nstderr:\n${dry.stderr}`);
  const dryOut = JSON.parse(dry.stdout) as {
    ok: boolean;
    dry_run: boolean;
    plan: { cells: Array<{ rate_source: string; rate?: { tokens_in: number }; repeats: number }> };
    snapshots: { harnesses: Array<{ harness: string }> };
  };
  assert.equal(dryOut.ok, true);
  assert.equal(dryOut.dry_run, true);
  assert.equal(dryOut.plan.cells[0]?.rate_source, "history");
  assert.equal(dryOut.plan.cells[0]?.rate?.tokens_in, 2000);
  assert.equal(dryOut.plan.cells[0]?.repeats, 2);
  for (const name of listAdapters()) {
    assert.ok(
      dryOut.snapshots.harnesses.some((entry) => entry.harness === name),
      `dry-run skipped automatic snapshot for ${name}`,
    );
  }

  const written = JSON.parse(await readFile(join(planOut, "plan.json"), "utf8")) as { schema: string };
  assert.equal(written.schema, "metabench/plan/v1");

  // Human output renders only the planned harness, not every supported one.
  const human = await runCli(
    [
      "run", "--dry-run",
      "--harness", "codex",
      "--benchmark", "examples/sha256-node",
      "--plan-out", join(dir, "human-plan"),
      "--results-dir", join(dir, "human-results"),
    ],
    { ...process.env, NO_COLOR: "1" },
  );
  assert.equal(human.exitCode, 0, `stdout:\n${human.stdout}\nstderr:\n${human.stderr}`);
  assert.match(human.stdout, /Metabench consumption — codex/);
  assert.doesNotMatch(human.stdout, /Metabench consumption — (?!codex\b)/);

  const consumption = await runCli(
    ["--json", "report", "consumption", planOut, "--window", "week"],
    { ...process.env },
  );
  assert.equal(consumption.exitCode, 0, `stdout:\n${consumption.stdout}\nstderr:\n${consumption.stderr}`);
  const compared = JSON.parse(consumption.stdout) as {
    ok: boolean;
    window: string;
    consumption: {
      total: {
        planned: { tokens_in: number; repeats: number };
        actual: { repeats: number };
        usage: { tokens?: number; repeats?: number };
      };
    };
  };
  assert.equal(compared.ok, true);
  assert.equal(compared.window, "week");
  assert.equal(compared.consumption.total.planned.repeats, 2);
  assert.equal(compared.consumption.total.planned.tokens_in, 4000);
  assert.equal(compared.consumption.total.actual.repeats, 0);
  assert.equal(compared.consumption.total.usage.tokens, 0);
  assert.equal(compared.consumption.total.usage.repeats, 0);
  const harnesses = (JSON.parse(consumption.stdout) as { harnesses: Array<{ harness: string }> }).harnesses;
  const names = harnesses.map((entry) => entry.harness);
  for (const name of listAdapters()) {
    assert.ok(names.includes(name), `missing snapshot for supported harness ${name}`);
    const after = JSON.parse(await readFile(join(planOut, "snapshots", name, "latest-after.json"), "utf8")) as {
      harness: string;
    };
    assert.equal(after.harness, name);
  }
});

function sampleResult(runId: string, timestamp: string): Record<string, unknown> {
  return {
    schema: "metabench/result/v1",
    run_id: runId,
    repeat_index: 0,
    timestamp,
    metabench: { version: "0.1.0" },
    host: { os: "linux", arch: "arm64", cpu: "test", cores: 8 },
    benchmark: {
      suite: "examples",
      task: "sha256-node",
      instruction: "default",
      manifest_sha: "0".repeat(64),
      content_sha: "1".repeat(64),
    },
    harness: { name: "claude-code", version: "1.0.0", model: "claude-opus-5" },
    execution: { isolated: true },
    run_cost: {
      wall_clock_seconds: 60,
      adapter_reported_wall_clock_seconds: 60,
      tokens_in: 1000,
      tokens_out: 200,
      cache_read_tokens: 0,
      cache_creation_tokens: 0,
      cost_usd: 0.1,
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
    correctness: { completion: 1, missing_required_files: [] },
    artifacts: { judge: "judge.json" },
  };
}

test("report consumption freezes week-open before and measures after minus before", async () => {
  const dir = await mkdtemp(join(tmpdir(), "metabench-snap-cli-"));
  const reportPath = join(dir, "report.json");
  const snapshotDir = join(dir, "snaps");
  await writeFile(reportPath, JSON.stringify({
    schema: "metabench/report/v1",
    generated_at: "2026-06-15T12:00:00.000Z",
    results: [sampleResult("run-1", "2026-06-15T10:30:00.000Z")],
  }), "utf8");

  const first = await runCli(
    [
      "--json", "report", "consumption", reportPath,
      "--window", "week",
      "--week", "2026-W25",
      "--snapshot-dir", snapshotDir,
    ],
    { ...process.env },
  );
  assert.equal(first.exitCode, 0, `stdout:\n${first.stdout}\nstderr:\n${first.stderr}`);
  const opened = JSON.parse(first.stdout) as {
    period: string;
    consumption: { total: { actual: { repeats: number } } };
    delta: { total: { actual: { repeats: number } } };
    harnesses: Array<{
      harness: string;
      baseline: string;
      snapshots: { before: { captured_at: string; consumption: { total: { actual: { repeats: number } } } } };
      consumption: { total: { actual: { repeats: number } } };
      delta: { total: { actual: { repeats: number } } };
    }>;
  };
  const openedClaude = opened.harnesses.find((entry) => entry.harness === "claude-code");
  assert.equal(opened.period, "2026-W25");
  assert.ok(openedClaude);
  assert.equal(openedClaude.baseline, "empty");
  assert.equal(openedClaude.snapshots.before.consumption.total.actual.repeats, 0);
  assert.equal(openedClaude.consumption.total.actual.repeats, 1);
  assert.equal(openedClaude.delta.total.actual.repeats, 1);
  assert.equal(opened.consumption.total.actual.repeats, 1);
  assert.equal(opened.delta.total.actual.repeats, 1);
  assert.deepEqual(
    opened.harnesses.map((entry) => entry.harness).sort(),
    [...listAdapters()].sort(),
  );

  await writeFile(reportPath, JSON.stringify({
    schema: "metabench/report/v1",
    generated_at: "2026-06-16T12:00:00.000Z",
    results: [
      sampleResult("run-1", "2026-06-15T10:30:00.000Z"),
      sampleResult("run-2", "2026-06-16T11:00:00.000Z"),
    ],
  }), "utf8");

  const second = await runCli(
    [
      "--json", "report", "consumption", reportPath,
      "--window", "week",
      "--week", "2026-W25",
      "--snapshot-dir", snapshotDir,
    ],
    { ...process.env },
  );
  assert.equal(second.exitCode, 0, `stdout:\n${second.stdout}\nstderr:\n${second.stderr}`);
  const closed = JSON.parse(second.stdout) as {
    consumption: { total: { actual: { repeats: number } } };
    delta: { total: { actual: { repeats: number } } };
    harnesses: Array<{
      harness: string;
      baseline: string;
      snapshots: { before: { captured_at: string; consumption: { total: { actual: { repeats: number } } } } };
      consumption: { total: { actual: { repeats: number } } };
      delta: { total: { actual: { repeats: number } } };
    }>;
  };
  const closedClaude = closed.harnesses.find((entry) => entry.harness === "claude-code");
  assert.ok(closedClaude);
  assert.equal(closedClaude.baseline, "week-open");
  assert.equal(closedClaude.snapshots.before.captured_at, openedClaude.snapshots.before.captured_at);
  assert.equal(closedClaude.snapshots.before.consumption.total.actual.repeats, 0);
  assert.equal(closedClaude.consumption.total.actual.repeats, 2);
  assert.equal(closedClaude.delta.total.actual.repeats, 2);
  assert.equal(closed.consumption.total.actual.repeats, 2);
  assert.equal(closed.delta.total.actual.repeats, 2);

  const beforeFile = JSON.parse(await readFile(join(snapshotDir, "claude-code", "weekly", "2026-W25", "before.json"), "utf8")) as {
    captured_at: string;
    phase: string;
    harness: string;
  };
  const afterFile = JSON.parse(await readFile(join(snapshotDir, "claude-code", "weekly", "2026-W25", "after.json"), "utf8")) as {
    phase: string;
    harness: string;
    consumption: { total: { actual: { repeats: number } } };
  };
  assert.equal(beforeFile.phase, "before");
  assert.equal(beforeFile.harness, "claude-code");
  assert.equal(beforeFile.captured_at, openedClaude.snapshots.before.captured_at);
  assert.equal(afterFile.phase, "after");
  assert.equal(afterFile.harness, "claude-code");
  assert.equal(afterFile.consumption.total.actual.repeats, 2);
  for (const name of listAdapters()) {
    assert.equal(
      (JSON.parse(await readFile(join(snapshotDir, name, "weekly", "2026-W25", "after.json"), "utf8")) as { harness: string }).harness,
      name,
    );
  }
});
