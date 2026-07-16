import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// End-to-end smoke-test coverage: spawn the real CLI (bin/metabench.js) to run
// `harness validate <name>` against a hand-authored custom bundle. The
// bundle's Dockerfile just layers FROM ${BASE_IMAGE} (a plain debian smoke base),
// and its command is a shell one-liner, so this exercises the full build + launch
// path without needing a real agent CLI or any auth. Docker is required (like the
// other e2e tests).
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const cliPath = join(repoRoot, "bin", "metabench.js");

// A tiny, quick-to-pull smoke base with a POSIX shell. Kept as a constant so the
// build is deterministic and does not depend on the host's default.
const SMOKE_BASE = "debian:bookworm-slim";
const DOCKERFILE = "ARG BASE_IMAGE\nFROM ${BASE_IMAGE}\n";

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
      { cwd: repoRoot, env, timeout: 300_000, maxBuffer: 32 * 1024 * 1024 },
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

async function withCustomBundle(
  command: string[],
  fn: (env: NodeJS.ProcessEnv) => Promise<void>,
  manifestFields: Record<string, unknown> = {},
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "metabench-smoke-e2e-"));
  try {
    const home = join(root, "home");
    const dir = join(home, "harnesses", "smoke-cli");
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, "harness.json"),
      JSON.stringify({
        name: "smoke-cli",
        type: "custom",
        version: "0.0.0",
        dockerfile: "Dockerfile",
        command,
        ...manifestFields,
      }),
      "utf8",
    );
    await writeFile(join(dir, "Dockerfile"), DOCKERFILE, "utf8");
    await fn({ ...process.env, METABENCH_HOME: home, METABENCH_HARNESS_SMOKE_BASE: SMOKE_BASE });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("harness validate <name> builds a custom harness and passes when it launches", async () => {
  await withCustomBundle(["sh", "-lc", "echo hello-from-smoke-harness"], async (env) => {
    const res = await runCli(["--json", "harness", "validate", "smoke-cli"], env);
    assert.equal(res.exitCode, 0, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
    const out = JSON.parse(res.stdout) as { ok: boolean; profiles: Array<{ ok: boolean; issues: string[] }> };
    assert.equal(out.ok, true, `expected hello pass, issues: ${JSON.stringify(out.profiles[0]?.issues)}`);
    assert.equal(out.profiles[0]?.ok, true);
  });
});

test("harness validate <name> fails when the custom harness does not launch", async () => {
  await withCustomBundle(["this-binary-does-not-exist"], async (env) => {
    const res = await runCli(["--json", "harness", "validate", "smoke-cli"], env);
    assert.equal(res.exitCode, 1, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
    const out = JSON.parse(res.stdout) as { ok: boolean; profiles: Array<{ ok: boolean; issues: string[] }> };
    assert.equal(out.ok, false);
    assert.match(out.profiles[0]?.issues.join(" ") ?? "", /hello check failed/);
  });
});

test("harness validate redacts a forwarded credential echoed by a failing custom CLI", async () => {
  const secret = "fake-smoke-validation-secret";
  await withCustomBundle(
    ["sh", "-lc", 'printf "%s\\n" "$SMOKE_API_KEY" >&2; exit 7'],
    async (env) => {
      env.SMOKE_API_KEY = secret;
      const res = await runCli(["--json", "harness", "validate", "smoke-cli"], env);
      assert.equal(res.exitCode, 1);
      assert.equal(`${res.stdout}\n${res.stderr}`.includes(secret), false);
      assert.match(res.stdout, /\[REDACTED\]/);
    },
    { authEnv: ["SMOKE_API_KEY"] },
  );
});

test("harness validate (all) stays static and does not build custom harnesses", async () => {
  await withCustomBundle(["this-binary-does-not-exist"], async (env) => {
    // No name → static sweep only, so the unrunnable command is never launched
    // and the bundle passes its static checks.
    const res = await runCli(["--json", "harness", "validate"], env);
    assert.equal(res.exitCode, 0, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
    const out = JSON.parse(res.stdout) as { profiles: Array<{ name: string; ok: boolean }> };
    const smoke = out.profiles.find((p) => p.name === "smoke-cli");
    assert.equal(smoke?.ok, true, `smoke-cli should statically validate; profiles: ${JSON.stringify(out.profiles)}`);
  });
});
