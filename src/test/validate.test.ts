import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { validateBenchmark } from "../benchmarks/validate.js";
import {
  parseGithubIssueUrl,
  renderGithubIssuePrompt,
  sha256Text,
  type GithubIssuePayload,
} from "../benchmarks/prompt.js";

const PROMPT = "# Demo task\n\nWrite the solution.\n";
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const cliPath = join(repoRoot, "bin", "metabench.js");

interface CliResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

async function writeBenchmark(
  instructionOverrides: Record<string, unknown> = {},
  extras: {
    prompt?: string;
    promptSource?: Record<string, unknown>;
    promptSnapshot?: { file: string; issue: GithubIssuePayload };
    testPrompt?: string;
    guidance?: string;
    omitDockerfile?: boolean;
    omitJudgeRun?: boolean;
  } = {},
): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "metabench-validate-"));
  return writeBenchmarkAt(dir, instructionOverrides, extras);
}

async function writeBenchmarkAt(
  dir: string,
  instructionOverrides: Record<string, unknown> = {},
  extras: {
    prompt?: string;
    promptSource?: Record<string, unknown>;
    promptSnapshot?: { file: string; issue: GithubIssuePayload };
    testPrompt?: string;
    guidance?: string;
    omitDockerfile?: boolean;
    omitJudgeRun?: boolean;
  } = {},
): Promise<string> {
  await mkdir(join(dir, "workspace"), { recursive: true });
  await mkdir(join(dir, "judge"), { recursive: true });

  if (!extras.omitJudgeRun) {
    const path = join(dir, "judge", "run.sh");
    await writeFile(path, "#!/bin/sh\nexit 0\n", "utf8");
    await chmod(path, 0o755);
  }
  if (!extras.omitDockerfile) {
    await writeFile(join(dir, "Dockerfile"), "FROM node:22-slim\n", "utf8");
  }

  const rootFields = {
    language: "javascript",
    output: { files: ["solve.js"] },
    ...instructionOverrides,
  };

  const manifest = {
    suite: "examples",
    id: "demo",
    title: "Demo benchmark",
    ...(extras.promptSource ? { prompt_source: extras.promptSource } : {}),
    test_prompt_file: extras.testPrompt ? "test-prompt.md" : undefined,
    ...rootFields,
  };

  await writeFile(join(dir, "benchmark.json"), JSON.stringify(manifest), "utf8");
  if (!extras.promptSource) await writeFile(join(dir, "prompt.md"), extras.prompt ?? PROMPT, "utf8");
  if (extras.promptSnapshot) {
    await writeFile(
      join(dir, extras.promptSnapshot.file),
      JSON.stringify(makeIssueSnapshot(extras.promptSource?.url as string, extras.promptSnapshot.issue)),
      "utf8",
    );
  }
  if (extras.testPrompt) await writeFile(join(dir, "test-prompt.md"), extras.testPrompt, "utf8");
  if (extras.guidance) await writeFile(join(dir, "AGENTS.md"), extras.guidance, "utf8");
  return join(dir, "benchmark.json");
}

function makeIssuePayload(overrides: Partial<GithubIssuePayload> = {}): GithubIssuePayload {
  return {
    number: 11,
    title: "Fix docs",
    state: "open",
    user: { login: "octocat" },
    labels: [],
    created_at: "2024-02-03T04:05:06Z",
    updated_at: "2024-02-04T05:06:07Z",
    body: "Please update the docs.",
    ...overrides,
  };
}

function makeIssueSnapshot(url: string, issue: GithubIssuePayload): Record<string, unknown> {
  const locator = parseGithubIssueUrl(url);
  const rendered = renderGithubIssuePrompt(locator, issue);
  const digest = sha256Text(rendered);
  return {
    schema: "metabench/prompt-snapshot/v1",
    source: {
      type: "github_issue",
      url: locator.url,
      api_url: locator.apiUrl,
      owner: locator.owner,
      repo: locator.repo,
      number: locator.number,
      title: issue.title,
      state: issue.state,
      author: issue.user.login,
      labels: issue.labels.map((label) => (typeof label === "string" ? label : label.name)),
      created_at: issue.created_at,
      updated_at: issue.updated_at,
      digest,
    },
    rendered_prompt: rendered,
    digest,
  };
}

function runCli(args: string[]): Promise<CliResult> {
  return new Promise((resolveRun, rejectRun) => {
    execFile(
      process.execPath,
      [cliPath, ...args],
      { cwd: repoRoot, timeout: 30_000, maxBuffer: 8 * 1024 * 1024 },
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

test("basic validation does not allocate a deep audit", async () => {
  const manifestPath = await writeBenchmark();
  const result = await validateBenchmark(manifestPath);

  assert.equal(result.ok, true);
  assert.equal(result.audit, undefined);
});

test("validation accepts authored prompts without completion-contract boilerplate", async () => {
  const manifestPath = await writeBenchmark();
  const result = await validateBenchmark(manifestPath);

  assert.equal(result.ok, true);
  assert.equal(
    result.issues.some((issue) => issue.message.includes("Completion contract (required)")),
    false,
  );
});

test("validation resolves referenced scripts from the workspace template", async () => {
  const manifestPath = await writeBenchmark({
    judge: { command: "cd \"$METABENCH_WORKSPACE\" && bash build.sh && judge/run.sh" },
  });
  const buildPath = join(dirname(manifestPath), "workspace", "build.sh");
  await writeFile(buildPath, "#!/bin/sh\nexit 0\n", "utf8");
  await chmod(buildPath, 0o755);

  const result = await validateBenchmark(manifestPath);

  assert.equal(result.ok, true);
  assert.equal(
    result.issues.some((issue) => issue.message.includes("script not found: build.sh")),
    false,
  );
});

test("validation checks the default Dockerfile even without an explicit docker block", async () => {
  const manifestPath = await writeBenchmark({}, { omitDockerfile: true });
  const result = await validateBenchmark(manifestPath);

  assert.equal(result.ok, false);
  assert.ok(result.issues.some((issue) => issue.message.includes("docker.dockerfile not found: Dockerfile")));
});

test("validation requires judge/run.sh in every benchmark", async () => {
  const manifestPath = await writeBenchmark({}, { omitJudgeRun: true });
  const result = await validateBenchmark(manifestPath);

  assert.equal(result.ok, false);
  assert.ok(result.issues.some((issue) => issue.message === "judge/run.sh is required"));
});

test("validation flags unexpected entries in the benchmark root", async () => {
  const manifestPath = await writeBenchmark();
  const dir = dirname(manifestPath);
  await writeFile(join(dir, "notes.txt"), "scratch\n", "utf8");
  await writeFile(join(dir, ".DS_Store"), "junk", "utf8");
  await mkdir(join(dir, "scratch"));

  const result = await validateBenchmark(manifestPath);

  assert.equal(result.ok, false);
  for (const entry of [".DS_Store", "notes.txt", "scratch"]) {
    assert.ok(
      result.issues.some(
        (issue) =>
          issue.level === "error" &&
          issue.message.includes(`unexpected entry in benchmark root: ${entry}`),
      ),
      `expected an unexpected-entry error for ${entry}`,
    );
  }
});

test("validation accepts manifest-referenced root entries", async () => {
  const url = "https://github.com/acme/widgets/issues/11";
  const manifestPath = await writeBenchmark(
    {},
    {
      promptSource: { type: "github_issue", url, snapshot_file: "issue-snapshot.json" },
      promptSnapshot: { file: "issue-snapshot.json", issue: makeIssuePayload() },
      testPrompt: "# Test prompt\n",
      guidance: "# Guidance\n",
    },
  );
  const result = await validateBenchmark(manifestPath);

  assert.equal(result.ok, true);
  assert.equal(
    result.issues.some((issue) => issue.message.includes("unexpected entry in benchmark root")),
    false,
  );
});

test("validation requires judge.command to invoke judge/run.sh", async () => {
  const manifestPath = await writeBenchmark({
    judge: { command: "scripts/respond.sh && scripts/judge.sh" },
  });
  const scriptsDir = join(dirname(manifestPath), "scripts");
  await mkdir(scriptsDir, { recursive: true });
  for (const script of ["respond.sh", "judge.sh"]) {
    const path = join(scriptsDir, script);
    await writeFile(path, "#!/bin/sh\nexit 0\n", "utf8");
    await chmod(path, 0o755);
  }
  const result = await validateBenchmark(manifestPath);

  assert.equal(result.ok, false);
  assert.ok(
    result.issues.some((issue) => issue.message === "judge.command must invoke judge/run.sh"),
  );
});

test("validation rejects Python judge helpers for declared non-Python code languages", async () => {
  const manifestPath = await writeBenchmark({ language: "swift" });
  const runPath = join(dirname(manifestPath), "judge", "run.sh");
  await writeFile(runPath, "#!/bin/sh\npython3 judge.py\n", "utf8");
  await chmod(runPath, 0o755);

  const result = await validateBenchmark(manifestPath);

  assert.equal(result.ok, false);
  assert.ok(
    result.issues.some((issue) => issue.message.includes('declared language "swift" must not use a Python judge stack')),
  );
});

test("validation allows any judge stack when instruction language is omitted", async () => {
  const manifestPath = await writeBenchmark({ language: undefined });
  const runPath = join(dirname(manifestPath), "judge", "run.sh");
  await writeFile(runPath, "#!/bin/sh\npython3 judge.py\n", "utf8");
  await chmod(runPath, 0o755);

  const result = await validateBenchmark(manifestPath);

  assert.equal(result.ok, true);
});

test("deep validation records split correctness evidence", async () => {
  const manifestPath = await writeBenchmark();
  const result = await validateBenchmark(manifestPath, { deep: true });

  assert.equal(result.ok, true);
  assert.equal(result.audit?.schema, "metabench/audit/v1");
  assert.equal(result.audit?.ok, true);
  assert.ok(result.audit?.findings.some((f) => f.code === "isolation.judge"));
  assert.ok(result.audit?.findings.some((f) => f.code === "noop.required_outputs_declared"));
});

test("CLI benchmark validate --deep --audit-out exits non-zero on a missing default judge script", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "metabench-validate-cli-"));
  await writeBenchmarkAt(join(rootDir, "benchmarks", "examples", "demo"), {}, { omitJudgeRun: true });
  const outPath = join(await mkdtemp(join(tmpdir(), "metabench-audit-out-")), "audit.json");

  const res = await runCli([
    "--root-dir", rootDir,
    "benchmark",
    "validate",
    "examples/demo",
    "--deep",
    "--audit-out", outPath,
  ]);

  assert.equal(res.exitCode, 1, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
  assert.match(res.stdout, /\[FAIL\] examples\/demo/);
  assert.match(res.stdout, /judge\/run\.sh is required/);

  const report = JSON.parse(await readFile(outPath, "utf8")) as {
    schema: string;
    ok: boolean;
    audits: Array<{ schema: string; ok: boolean; findings: Array<{ code: string }> }>;
  };
  assert.equal(report.schema, "metabench/audit-report/v1");
  assert.equal(report.ok, false);
  assert.equal(report.audits.length, 1);
  assert.equal(report.audits[0]!.schema, "metabench/audit/v1");
  assert.ok(report.audits[0]!.findings.some((f) => f.code === "baseline.validation_error"));
  assert.ok(report.audits[0]!.findings.some((f) => f.code === "script.missing"));
});

test("CLI benchmark validate emits parseable JSON with --json", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "metabench-validate-cli-json-"));
  await writeBenchmarkAt(join(rootDir, "benchmarks", "examples", "demo"), {}, { omitJudgeRun: true });
  const outPath = join(await mkdtemp(join(tmpdir(), "metabench-audit-out-json-")), "audit.json");

  const res = await runCli([
    "--json",
    "--root-dir", rootDir,
    "benchmark",
    "validate",
    "examples/demo",
    "--deep",
    "--audit-out", outPath,
  ]);

  assert.equal(res.exitCode, 1, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
  assert.doesNotMatch(res.stdout, /\x1B\[/);
  const output = JSON.parse(res.stdout) as {
    ok: boolean;
    targets: Array<{ slug: string; ok: boolean; issues: Array<{ message: string }> }>;
    audit_report: { ok: boolean };
  };
  assert.equal(output.ok, false);
  assert.equal(output.targets.length, 1);
  assert.equal(output.targets[0]!.slug, "examples/demo");
  assert.equal(output.targets[0]!.ok, false);
  assert.ok(output.targets[0]!.issues.some((issue) => issue.message === "judge/run.sh is required"));
  assert.equal(output.audit_report.ok, false);
  assert.ok(JSON.parse(await readFile(outPath, "utf8")));
});

test("CLI benchmark validate --deep --audit-out exits non-zero on concrete validation errors", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "metabench-validate-cli-fail-"));
  await writeBenchmarkAt(join(rootDir, "benchmarks", "examples", "demo"), {
    judge: { command: "scripts/missing.sh" },
  });
  const outPath = join(await mkdtemp(join(tmpdir(), "metabench-audit-out-fail-")), "audit.json");

  const res = await runCli([
    "--root-dir", rootDir,
    "benchmark",
    "validate",
    "examples/demo",
    "--audit-out", outPath,
  ]);

  assert.equal(res.exitCode, 1, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
  assert.match(res.stdout, /\[FAIL\] examples\/demo/);

  const report = JSON.parse(await readFile(outPath, "utf8")) as {
    ok: boolean;
    audits: Array<{ ok: boolean; findings: Array<{ code: string }> }>;
  };
  assert.equal(report.ok, false);
  assert.equal(report.audits[0]!.ok, false);
  assert.ok(report.audits[0]!.findings.some((f) => f.code === "script.missing"));
});

test("deep validation warns on static answer-leak markers in prompt guidance", async () => {
  const manifestPath = await writeBenchmark(
    {},
    { guidance: "Do not reveal expected_hex from the answer key.\n" },
  );
  const result = await validateBenchmark(manifestPath, { deep: true });

  assert.equal(result.ok, true);
  assert.equal(result.audit?.ok, true);
  assert.ok(
    result.audit?.findings.some(
      (f) =>
        f.code === "prompt.possible_answer_leak" &&
        f.level === "warning" &&
        f.path === "AGENTS.md",
    ),
  );
});

test("deep validation audits issue-backed prompt text with source label", async () => {
  const url = "https://github.com/acme/widgets/issues/11";
  const manifestPath = await writeBenchmark(
    {},
    {
      promptSource: {
        type: "github_issue",
        url,
        snapshot_file: "issue-snapshot.json",
      },
      promptSnapshot: {
        file: "issue-snapshot.json",
        issue: makeIssuePayload({ body: "Do not mention expected_hex in the task." }),
      },
    },
  );
  const result = await validateBenchmark(manifestPath, { deep: true });

  assert.equal(result.ok, true);
  assert.ok(
    result.audit?.findings.some(
      (f) =>
        f.code === "prompt.possible_answer_leak" &&
        f.level === "warning" &&
        f.path === `prompt_source.github_issue ${url}`,
    ),
  );
});
