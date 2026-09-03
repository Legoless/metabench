import { parseRepeats } from "../cli.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const cliPath = join(repoRoot, "bin", "metabench.js");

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
    const res = await runCli(["--json", "harness", "list"], env, root);
    assert.equal(res.exitCode, 0, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
    const profiles = JSON.parse(res.stdout) as Array<{ name: string }>;
    assert.ok(profiles.some((profile) => profile.name === "from-cwd-dotenv"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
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

test("harness install-skill copies the bundled create-custom-harness skill into --dest", async () => {
  const dir = await mkdtemp(join(tmpdir(), "metabench-install-harness-skill-"));
  const dest = join(dir, "skills");

  const res = await runCli(["--json", "harness", "install-skill", "--dest", dest], { ...process.env });

  assert.equal(res.exitCode, 0, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
  const output = JSON.parse(res.stdout) as { ok: boolean; skill?: string; dest?: string };
  assert.equal(output.ok, true);
  assert.equal(output.skill, "create-custom-harness");
  assert.equal(output.dest, join(dest, "create-custom-harness"));

  const installed = await readFile(join(dest, "create-custom-harness", "SKILL.md"), "utf8");
  assert.match(installed, /name:\s*create-custom-harness/);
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
