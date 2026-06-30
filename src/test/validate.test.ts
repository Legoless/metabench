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
  } = {},
): Promise<string> {
  await mkdir(join(dir, "workspace"), { recursive: true });
  await mkdir(join(dir, "reference", "js"), { recursive: true });
  await mkdir(join(dir, "scripts"), { recursive: true });

  const scripts = [
    "respond.sh",
    "judge.sh",
    "oracle.sh",
    "test.sh",
  ];
  for (const script of scripts) {
    const path = join(dir, "scripts", script);
    await writeFile(path, "#!/bin/sh\nexit 0\n", "utf8");
    await chmod(path, 0o755);
  }
  if (!extras.omitDockerfile) {
    await writeFile(join(dir, "Dockerfile"), "FROM node:22-slim\nRUN mkdir -p /workspace /benchmark /out\n", "utf8");
  }

  const instruction = {
    id: "js",
    language: "javascript",
    workspace_template: "workspace",
    expectedOutputs: ["solve.js"],
    respond_command: "scripts/respond.sh {{workspace}}",
    judge_command: "scripts/judge.sh",
    reference: {
      oracle_command: "scripts/oracle.sh",
    },
    ...instructionOverrides,
  };

  const manifest = {
    schema: "metabench/benchmark/v1",
    suite: "examples",
    task: "demo",
    title: "Demo benchmark",
    ...(extras.promptSource ? { prompt_source: extras.promptSource } : { prompt_file: "prompt.md" }),
    test_prompt_file: extras.testPrompt ? "test-prompt.md" : undefined,
    instructions: [instruction],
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
    respond_command: "cd {{workspace}} && bash build.sh",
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

test("validation rejects missing answer mask paths", async () => {
  const manifestPath = await writeBenchmark({
    answer_masks: ["judge/missing-answer.json"],
  });
  const result = await validateBenchmark(manifestPath);

  assert.equal(result.ok, false);
  assert.ok(result.issues.some((issue) => issue.message.includes("answer_masks path not found: judge/missing-answer.json")));
});

test("validation rejects answer-like judge files not declared in answer_masks", async () => {
  const manifestPath = await writeBenchmark();
  await mkdir(join(dirname(manifestPath), "judge"), { recursive: true });
  await writeFile(join(dirname(manifestPath), "judge", "expected-answer.json"), '{"expected":"secret"}\n', "utf8");

  const result = await validateBenchmark(manifestPath);

  assert.equal(result.ok, false);
  assert.ok(result.issues.some((issue) => issue.message.includes("answer-like judge files must be declared in answer_masks: judge/expected-answer.json")));
});

test("validation rejects partially declared answer-like judge files", async () => {
  const manifestPath = await writeBenchmark({
    answer_masks: ["judge/expected-answer.json"],
  });
  await mkdir(join(dirname(manifestPath), "judge"), { recursive: true });
  await writeFile(join(dirname(manifestPath), "judge", "expected-answer.json"), '{"expected":"secret"}\n', "utf8");
  await writeFile(join(dirname(manifestPath), "judge", "expected-extra.json"), '{"expected":"other-secret"}\n', "utf8");

  const result = await validateBenchmark(manifestPath);

  assert.equal(result.ok, false);
  assert.ok(result.issues.some((issue) => issue.message.includes("answer-like judge files must be declared in answer_masks: judge/expected-extra.json")));
});

test("validation rejects nested answer-like judge files not declared in answer_masks", async () => {
  const manifestPath = await writeBenchmark({
    answer_masks: ["judge/expected-answer.json"],
  });
  await mkdir(join(dirname(manifestPath), "judge", "data"), { recursive: true });
  await writeFile(join(dirname(manifestPath), "judge", "expected-answer.json"), '{"expected":"secret"}\n', "utf8");
  await writeFile(join(dirname(manifestPath), "judge", "data", "expected-extra.json"), '{"expected":"other-secret"}\n', "utf8");

  const result = await validateBenchmark(manifestPath);

  assert.equal(result.ok, false);
  assert.ok(result.issues.some((issue) => issue.message.includes("answer-like judge files must be declared in answer_masks: judge/data/expected-extra.json")));
});

test("validation accepts a declared answer mask directory for nested answer files", async () => {
  const manifestPath = await writeBenchmark({
    answer_masks: ["judge/data"],
  });
  await mkdir(join(dirname(manifestPath), "judge", "data"), { recursive: true });
  await writeFile(join(dirname(manifestPath), "judge", "data", "expected-extra.json"), '{"expected":"other-secret"}\n', "utf8");

  const result = await validateBenchmark(manifestPath);

  assert.equal(result.ok, true);
});

test("validation rejects answer mask traversal", async () => {
  const manifestPath = await writeBenchmark({
    answer_masks: ["judge/../../workspace/answer.json"],
  });
  const result = await validateBenchmark(manifestPath);

  assert.equal(result.ok, false);
  assert.ok(result.issues.some((issue) => issue.message.includes("answer_masks.0: path must be relative and inside the benchmark")));
});

test("deep validation records split correctness and oracle evidence", async () => {
  const manifestPath = await writeBenchmark();
  const result = await validateBenchmark(manifestPath, { deep: true });

  assert.equal(result.ok, true);
  assert.equal(result.audit?.schema, "metabench/audit/v1");
  assert.equal(result.audit?.ok, true);
  assert.ok(result.audit?.findings.some((f) => f.code === "isolation.respond_judge_split"));
  assert.ok(result.audit?.findings.some((f) => f.code === "oracle.command_present"));
  assert.ok(result.audit?.findings.some((f) => f.code === "noop.required_outputs_declared"));
});

test("deep validation rejects legacy runCommand", async () => {
  const manifestPath = await writeBenchmark({
    runCommand: "scripts/test.sh",
    respond_command: undefined,
    judge_command: undefined,
    reference: {},
  });
  const result = await validateBenchmark(manifestPath, { deep: true });

  assert.equal(result.ok, false);
  assert.ok(result.issues.some((issue) => issue.message.includes("runCommand is no longer supported")));
  assert.equal(result.audit?.ok, false);
  assert.ok(result.audit?.findings.some((f) => f.code === "baseline.manifest_load_failed"));
});

test("CLI benchmark validate --deep --audit-out exits non-zero on legacy runCommand", async () => {
  const benchmarksRoot = await mkdtemp(join(tmpdir(), "metabench-validate-cli-"));
  await writeBenchmarkAt(join(benchmarksRoot, "examples", "demo"), {
    runCommand: "scripts/test.sh",
    respond_command: undefined,
    judge_command: undefined,
    reference: {},
  });
  const outPath = join(await mkdtemp(join(tmpdir(), "metabench-audit-out-")), "audit.json");

  const res = await runCli([
    "benchmark",
    "validate",
    "examples/demo",
    "--benchmarks-dir", benchmarksRoot,
    "--deep",
    "--audit-out", outPath,
  ]);

  assert.equal(res.exitCode, 1, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
  assert.match(res.stdout, /\[FAIL\] examples\/demo/);
  assert.match(res.stdout, /runCommand is no longer supported/);

  const report = JSON.parse(await readFile(outPath, "utf8")) as {
    schema: string;
    ok: boolean;
    audits: Array<{ schema: string; ok: boolean; findings: Array<{ code: string }> }>;
  };
  assert.equal(report.schema, "metabench/audit-report/v1");
  assert.equal(report.ok, false);
  assert.equal(report.audits.length, 1);
  assert.equal(report.audits[0]!.schema, "metabench/audit/v1");
  assert.ok(report.audits[0]!.findings.some((f) => f.code === "baseline.manifest_load_failed"));
});

test("CLI benchmark validate emits parseable JSON with --json", async () => {
  const benchmarksRoot = await mkdtemp(join(tmpdir(), "metabench-validate-cli-json-"));
  await writeBenchmarkAt(join(benchmarksRoot, "examples", "demo"), {
    runCommand: "scripts/test.sh",
    respond_command: undefined,
    judge_command: undefined,
    reference: {},
  });
  const outPath = join(await mkdtemp(join(tmpdir(), "metabench-audit-out-json-")), "audit.json");

  const res = await runCli([
    "--json",
    "benchmark",
    "validate",
    "examples/demo",
    "--benchmarks-dir", benchmarksRoot,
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
  assert.ok(output.targets[0]!.issues.some((issue) => issue.message.includes("runCommand is no longer supported")));
  assert.equal(output.audit_report.ok, false);
  assert.ok(JSON.parse(await readFile(outPath, "utf8")));
});

test("CLI benchmark validate --deep --audit-out exits non-zero on concrete validation errors", async () => {
  const benchmarksRoot = await mkdtemp(join(tmpdir(), "metabench-validate-cli-fail-"));
  await writeBenchmarkAt(join(benchmarksRoot, "examples", "demo"), {
    judge_command: "scripts/missing.sh",
  });
  const outPath = join(await mkdtemp(join(tmpdir(), "metabench-audit-out-fail-")), "audit.json");

  const res = await runCli([
    "benchmark",
    "validate",
    "examples/demo",
    "--benchmarks-dir", benchmarksRoot,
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
