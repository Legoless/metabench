import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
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

function runCli(args: string[], env: NodeJS.ProcessEnv): Promise<CliResult> {
  return new Promise((resolveRun, rejectRun) => {
    execFile(
      process.execPath,
      [cliPath, ...args],
      { cwd: repoRoot, env, timeout: 10_000 },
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

test("top-level help omits redundant and internal commands", async () => {
  const res = await runCli(["--help"], { ...process.env });

  assert.equal(res.exitCode, 0, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
  assert.match(res.stdout, /^\s+report\b/m);
  assert.match(res.stdout, /^\s+benchmark\b/m);
  assert.match(res.stdout, /^\s+harness\b/m);
  assert.doesNotMatch(res.stdout, /^\s+view-report\b/m);
  assert.doesNotMatch(res.stdout, /^\s+refresh-fixtures\b/m);
  assert.doesNotMatch(res.stdout, /^\s+list\b/m);
  assert.doesNotMatch(res.stdout, /^\s+validate\b/m);
});

test("benchmark and harness expose grouped subcommands", async () => {
  const benchmark = await runCli(["benchmark", "--help"], { ...process.env });
  const harness = await runCli(["harness", "--help"], { ...process.env });

  assert.equal(benchmark.exitCode, 0, `stdout:\n${benchmark.stdout}\nstderr:\n${benchmark.stderr}`);
  assert.equal(harness.exitCode, 0, `stdout:\n${harness.stdout}\nstderr:\n${harness.stderr}`);
  assert.match(benchmark.stdout, /^\s+list\b/m);
  assert.match(benchmark.stdout, /^\s+validate\b/m);
  assert.match(harness.stdout, /^\s+list\b/m);
  assert.match(harness.stdout, /^\s+validate\b/m);
});
