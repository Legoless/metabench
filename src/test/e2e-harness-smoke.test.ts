import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { ClaudeCodeAdapter } from "../adapters/claude-code.js";
import { SecretRegistry } from "../adapters/secrets.js";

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
        effort: "not_applicable",
        version: "0.0.0",
        dockerfile: "Dockerfile",
        command,
        ...manifestFields,
      }),
      "utf8",
    );
    await writeFile(join(dir, "Dockerfile"), DOCKERFILE, "utf8");
    // The CLI runs with cwd = repo root: keep host METABENCH_* knobs and a
    // developer's untracked .env out of it (the env file path never exists).
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("METABENCH_")));
    await fn({
      ...env,
      METABENCH_ENV_FILE: join(root, "no.env"),
      METABENCH_HOME: home,
      METABENCH_HARNESS_SMOKE_BASE: SMOKE_BASE,
    });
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

// Container mode must run the image's `claude`: a host METABENCH_CLAUDE_BIN path
// does not exist inside the agent container, so the run would fail to launch.
test("claude-code runs the image's claude in a container, not a host METABENCH_CLAUDE_BIN", async () => {
  const docker = promisify(execFile);
  const root = await mkdtemp(join(tmpdir(), "metabench-claude-bin-e2e-"));
  const ref = `metabench-test-claude-bin:${randomBytes(4).toString("hex")}`;
  const prior = { bin: process.env.METABENCH_CLAUDE_BIN, key: process.env.ANTHROPIC_API_KEY };
  const adapter = new ClaudeCodeAdapter({ extraArgs: ["--effort", "max"] });
  try {
    const context = join(root, "image");
    await mkdir(context);
    const result = JSON.stringify({ type: "result", result: "from-image-claude" });
    await writeFile(join(context, "claude"), `#!/bin/sh\ncat >/dev/null\necho '${result}'\n`, "utf8");
    await chmod(join(context, "claude"), 0o755);
    await writeFile(join(context, "Dockerfile"), `FROM ${SMOKE_BASE}\nCOPY claude /usr/local/bin/claude\n`, "utf8");
    await docker("docker", ["build", "-q", "-t", ref, context], { timeout: 300_000 });
    const { stdout: id } = await docker("docker", ["image", "inspect", "--format", "{{.Id}}", ref]);
    // Stand in for describe(), which would compose a real Claude Code image.
    (adapter as unknown as { harnessImage: { ref: string; id: string } }).harnessImage = { ref, id: id.trim() };
    process.env.METABENCH_CLAUDE_BIN = "/host/only/claude";
    process.env.ANTHROPIC_API_KEY = "sk-smoke-not-a-real-key";
    const workspaceDir = join(root, "workspace");
    const logDir = join(root, "logs");
    await mkdir(workspaceDir);
    await mkdir(logDir);
    const run = await adapter.run({
      prompt: "solve",
      workspaceDir,
      manifest: {} as never,
      instruction: {} as never,
      network: { mode: "open", containerize: true, allow: [] },
      env: { runId: "claude-bin", logDir },
      secrets: new SecretRegistry(),
    });
    assert.equal(run.finalMessage, "from-image-claude", JSON.stringify(run));
  } finally {
    await adapter.dispose();
    for (const [k, v] of [["METABENCH_CLAUDE_BIN", prior.bin], ["ANTHROPIC_API_KEY", prior.key]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await docker("docker", ["rmi", "-f", ref]).catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});
