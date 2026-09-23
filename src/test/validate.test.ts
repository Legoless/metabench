import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp as makeTempDir, readFile, rename, rm, writeFile } from "node:fs/promises";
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

// Keep the developer's untracked repo-root .env out of CLI runs under test.
process.env.METABENCH_ENV_FILE = join(tmpdir(), `metabench-no-dotenv-${process.pid}`, ".env");

const PROMPT = "# Demo task\n\nWrite the solution.\n";
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const cliPath = join(repoRoot, "bin", "metabench.js");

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

async function writeBenchmark(
  instructionOverrides: Record<string, unknown> = {},
  extras: {
    prompt?: string;
    promptSource?: Record<string, unknown>;
    promptSnapshot?: { file: string; issue: GithubIssuePayload };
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

function runCli(args: string[], env?: NodeJS.ProcessEnv): Promise<CliResult> {
  return new Promise((resolveRun, rejectRun) => {
    execFile(
      process.execPath,
      [cliPath, ...args],
      {
        cwd: repoRoot,
        timeout: 30_000,
        maxBuffer: 8 * 1024 * 1024,
        ...(env ? { env: { ...process.env, ...env } } : {}),
      },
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
    result.issues.some((issue) => issue.message.includes("referenced file not found: build.sh")),
    false,
  );
});

test("validation resolves {{workspace}} helpers using the configured workspace path", async () => {
  const manifestPath = await writeBenchmark({
    workspace: { type: "filesystem", path: "starter" },
    judge: { command: "node {{workspace}}/grade.cjs && /benchmark/judge/run.sh" },
  });
  const dir = dirname(manifestPath);
  await rename(join(dir, "workspace"), join(dir, "starter"));

  const missing = await validateBenchmark(manifestPath);
  assert.ok(
    missing.issues.some(
      (issue) => issue.message === "referenced file not found: starter/grade.cjs",
    ),
  );

  await writeFile(join(dir, "starter", "grade.cjs"), "process.exit(0);\n", "utf8");
  assert.equal((await validateBenchmark(manifestPath)).ok, true);
});

test("validation defers {{workspace}} helper checks for git workspaces", async () => {
  const manifestPath = await writeBenchmark({
    workspace: {
      type: "git",
      source: "https://example.com/acme/repo.git",
      ref: "0123456789abcdef",
    },
    judge: { command: "node {{workspace}}/grade.cjs && /benchmark/judge/run.sh" },
  });
  await rm(join(dirname(manifestPath), "workspace"), { recursive: true });

  const result = await validateBenchmark(manifestPath);

  assert.equal(result.ok, true);
  assert.equal(
    result.issues.some((issue) => issue.message.includes("grade.cjs")),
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

test("validation errors when judge/run.sh is not executable", async () => {
  const manifestPath = await writeBenchmark();
  const runPath = join(dirname(manifestPath), "judge", "run.sh");
  await chmod(runPath, 0o644);

  const result = await validateBenchmark(manifestPath);

  assert.equal(result.ok, false);
  assert.ok(
    result.issues.some(
      (issue) => issue.level === "error" && issue.message === "judge/run.sh is not executable",
    ),
  );
});

test("validation errors when judge/run.sh references a missing helper", async () => {
  const manifestPath = await writeBenchmark({ language: undefined });
  const runPath = join(dirname(manifestPath), "judge", "run.sh");
  await writeFile(runPath, "#!/bin/sh\npython3 judge/helper.py\n", "utf8");
  await chmod(runPath, 0o755);

  const result = await validateBenchmark(manifestPath);

  assert.equal(result.ok, false);
  assert.ok(
    result.issues.some(
      (issue) => issue.level === "error" && issue.message === "referenced file not found: judge/helper.py",
    ),
  );
});

test("validation finds helper references in option assignments", async () => {
  const manifestPath = await writeBenchmark({ language: undefined });
  const runPath = join(dirname(manifestPath), "judge", "run.sh");
  await writeFile(
    runPath,
    "#!/bin/sh\nnode --config=judge/missing.json --require=judge/missing.js\n",
    "utf8",
  );

  const result = await validateBenchmark(manifestPath);

  assert.equal(result.ok, false);
  for (const rel of ["judge/missing.json", "judge/missing.js"]) {
    assert.ok(
      result.issues.some((issue) => issue.message === `referenced file not found: ${rel}`),
      `expected missing reference for ${rel}`,
    );
  }
});

test("validation resolves helper references from the /benchmark runtime mount", async () => {
  const manifestPath = await writeBenchmark({ language: undefined });
  const runPath = join(dirname(manifestPath), "judge", "run.sh");
  await writeFile(runPath, "#!/bin/sh\npython3 /benchmark/judge/missing.py\n", "utf8");

  const result = await validateBenchmark(manifestPath);

  assert.equal(result.ok, false);
  assert.ok(
    result.issues.some(
      (issue) => issue.message === "referenced file not found: judge/missing.py",
    ),
  );
});

test("validation errors when judge/run.sh references missing Swift and Go helpers", async () => {
  const manifestPath = await writeBenchmark({ language: undefined });
  const runPath = join(dirname(manifestPath), "judge", "run.sh");
  await writeFile(
    runPath,
    '#!/bin/sh\nswift "$SCRIPT_DIR/missing.swift"\ngo run "$SCRIPT_DIR/missing.go"\n',
    "utf8",
  );

  const result = await validateBenchmark(manifestPath);

  assert.equal(result.ok, false);
  for (const rel of ["judge/missing.swift", "judge/missing.go"]) {
    assert.ok(
      result.issues.some((issue) => issue.message === `referenced file not found: ${rel}`),
      `expected missing reference for ${rel}`,
    );
  }
});

test("validation accepts judge/run.sh references that exist", async () => {
  const manifestPath = await writeBenchmark({ language: undefined });
  const dir = dirname(manifestPath);
  const runPath = join(dir, "judge", "run.sh");
  await writeFile(runPath, "#!/bin/sh\npython3 judge/helper.py\n", "utf8");
  await chmod(runPath, 0o755);
  await writeFile(join(dir, "judge", "helper.py"), "print('ok')\n", "utf8");

  const result = await validateBenchmark(manifestPath);

  assert.equal(result.ok, true);
  assert.equal(
    result.issues.some((issue) => issue.message.includes("referenced file not found")),
    false,
  );
});

test("validation ignores agent outputs and files produced earlier by the judge", async () => {
  const manifestPath = await writeBenchmark({
    language: undefined,
    output: { files: ["solution.py"] },
  });
  const dir = dirname(manifestPath);
  await writeFile(
    join(dir, "judge", "run.sh"),
    [
      "#!/bin/sh",
      "python3 solution.py < judge/cases.json > actual.json",
      "python3 judge/grade.py actual.json",
      "",
    ].join("\n"),
    "utf8",
  );
  await writeFile(join(dir, "judge", "cases.json"), "{}\n", "utf8");
  await writeFile(join(dir, "judge", "grade.py"), "print('ok')\n", "utf8");

  const result = await validateBenchmark(manifestPath);

  assert.equal(result.ok, true);
  for (const rel of ["solution.py", "actual.json"]) {
    assert.equal(
      result.issues.some((issue) => issue.message === `referenced file not found: ${rel}`),
      false,
      rel,
    );
  }
});

test("validation requires missing input operands but not earlier output redirects", async () => {
  const manifestPath = await writeBenchmark({ language: undefined });
  const dir = dirname(manifestPath);
  await writeFile(
    join(dir, "judge", "run.sh"),
    [
      "#!/bin/sh",
      "node judge/grade.js missing-fixture.json",
      "printf '{}' > ./actual.txt",
      "diff actual.txt expected.txt",
      "diff late.txt expected.txt",
      "printf '{}' > late.txt",
      "",
    ].join("\n"),
    "utf8",
  );
  await writeFile(join(dir, "judge", "grade.js"), "process.exit(0);\n", "utf8");

  const result = await validateBenchmark(manifestPath);

  assert.equal(result.ok, false);
  for (const rel of ["missing-fixture.json", "expected.txt", "late.txt"]) {
    assert.ok(
      result.issues.some((issue) => issue.message === `referenced file not found: ${rel}`),
      rel,
    );
  }
  assert.equal(
    result.issues.some((issue) => issue.message === "referenced file not found: actual.txt"),
    false,
  );
});

test("validation treats a literal METABENCH_OUT assignment as produced", async () => {
  const manifestPath = await writeBenchmark({ language: undefined });
  const dir = dirname(manifestPath);
  await writeFile(
    join(dir, "judge", "run.sh"),
    "#!/bin/sh\nMETABENCH_OUT=./result.json node judge/grade.js\ncat result.json\n",
    "utf8",
  );
  await writeFile(join(dir, "judge", "grade.js"), "process.exit(0);\n", "utf8");

  assert.equal((await validateBenchmark(manifestPath)).ok, true);
});

test("validation does not carry produced paths across separate shell sources", async () => {
  const manifestPath = await writeBenchmark({
    language: undefined,
    judge: { command: "judge/run.sh; printf x > actual.json" },
  });
  await writeFile(join(dirname(manifestPath), "judge", "run.sh"), "#!/bin/sh\ncat actual.json\n", "utf8");

  const result = await validateBenchmark(manifestPath);

  assert.equal(result.ok, false);
  assert.ok(
    result.issues.some((issue) => issue.message === "referenced file not found: actual.json"),
  );
});

test("validation rejects referenced files outside the benchmark", async () => {
  const parent = await mkdtemp(join(tmpdir(), "metabench-validate-traversal-"));
  const manifestPath = await writeBenchmarkAt(join(parent, "task"), { language: undefined });
  await writeFile(join(parent, "outside.py"), "print('outside')\n", "utf8");
  await writeFile(
    join(dirname(manifestPath), "judge", "run.sh"),
    "#!/bin/sh\npython3 ../outside.py\npython3 '../*.py'\nprintf x > ../outside-output.json\n",
    "utf8",
  );

  const result = await validateBenchmark(manifestPath);

  assert.equal(result.ok, false);
  assert.ok(
    result.issues.some(
      (issue) =>
        issue.level === "error" &&
        issue.message === "invalid referenced file: path must not contain '..' segments: ../outside.py",
    ),
  );
  assert.ok(
    result.issues.some(
      (issue) =>
        issue.level === "error" &&
      issue.message === "invalid referenced file: path must not contain '..' segments: ../*.py",
    ),
  );
  assert.ok(
    result.issues.some(
      (issue) =>
        issue.level === "error" &&
        issue.message ===
          "invalid referenced file: path must not contain '..' segments: ../outside-output.json",
    ),
  );
});

test("validation resolves $SCRIPT_DIR references into the judge folder", async () => {
  const manifestPath = await writeBenchmark({ language: undefined });
  const dir = dirname(manifestPath);
  const runPath = join(dir, "judge", "run.sh");
  await writeFile(runPath, '#!/bin/sh\npython3 "$SCRIPT_DIR/helper.py"\n', "utf8");
  await chmod(runPath, 0o755);
  await writeFile(join(dir, "judge", "helper.py"), "print('ok')\n", "utf8");

  const result = await validateBenchmark(manifestPath);

  assert.equal(result.ok, true);
  assert.equal(
    result.issues.some((issue) => issue.message.includes("referenced file not found")),
    false,
  );
});

test("validation finds input redirects and references before shell separators", async () => {
  const manifestPath = await writeBenchmark({ language: undefined });
  const runPath = join(dirname(manifestPath), "judge", "run.sh");
  await writeFile(
    runPath,
    "#!/bin/sh\ncat < judge/missing.json\npython3 judge/missing.py;\n",
    "utf8",
  );

  const result = await validateBenchmark(manifestPath);

  assert.equal(result.ok, false);
  for (const rel of ["judge/missing.json", "judge/missing.py"]) {
    assert.ok(
      result.issues.some((issue) => issue.message === `referenced file not found: ${rel}`),
      `expected missing reference for ${rel}`,
    );
  }
});

test("validation scans attached input redirects as separate file references", async () => {
  const manifestPath = await writeBenchmark({ language: undefined });
  const dir = dirname(manifestPath);
  await writeFile(
    join(dir, "judge", "run.sh"),
    "#!/bin/sh\nnode judge/foo.js<judge/input.json\nnode judge/foo.js>judge/output.json\n",
    "utf8",
  );

  const missing = await validateBenchmark(manifestPath);
  for (const rel of ["judge/foo.js", "judge/input.json"]) {
    assert.ok(
      missing.issues.some((issue) => issue.message === `referenced file not found: ${rel}`),
      `expected missing reference for ${rel}`,
    );
  }
  assert.equal(
    missing.issues.some((issue) => issue.message.includes("judge/output.json")),
    false,
    "output redirect targets are produced, not required inputs",
  );

  await writeFile(join(dir, "judge", "foo.js"), "process.stdin.resume();\n", "utf8");
  await writeFile(join(dir, "judge", "input.json"), "{}\n", "utf8");
  assert.equal((await validateBenchmark(manifestPath)).ok, true);
});

test("validation ignores file-looking text inside heredocs", async () => {
  const manifestPath = await writeBenchmark({ language: undefined });
  const runPath = join(dirname(manifestPath), "judge", "run.sh");
  await writeFile(
    runPath,
    "#!/bin/sh\ncat <<'JSON'\njudge/not-a-reference.json\nJSON\n",
    "utf8",
  );

  const result = await validateBenchmark(manifestPath);

  assert.equal(result.ok, true);
  assert.equal(
    result.issues.some((issue) => issue.message.includes("judge/not-a-reference.json")),
    false,
  );
});

test("validation does not treat quoted globs as literal file references", async () => {
  const manifestPath = await writeBenchmark({ language: undefined });
  const dir = dirname(manifestPath);
  await mkdir(join(dir, "fixtures"));
  await writeFile(join(dir, "fixtures", "case.json"), "{}\n", "utf8");
  await writeFile(
    join(dir, "judge", "run.sh"),
    [
      "#!/bin/sh",
      "for path in fixtures/*.json; do node judge/check.js \"$path\"; done",
      "find . -name '*.json' -exec node judge/check.js {} \\;",
      "",
    ].join("\n"),
    "utf8",
  );
  await writeFile(join(dir, "judge", "check.js"), "process.exit(0);\n", "utf8");

  const result = await validateBenchmark(manifestPath);

  assert.equal(result.ok, true);
  assert.equal(
    result.issues.some((issue) => issue.message === "referenced file not found: *.json"),
    false,
  );
  assert.equal(
    result.issues.some((issue) => issue.message.includes("unexpected entry in benchmark root: fixtures")),
    false,
  );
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

test("validation requires an actual judge/run.sh command token", async () => {
  for (const command of [
    "echo judge/run.sh",
    "echo 2>&1 judge/run.sh",
    "true # judge/run.sh",
    "judge/run.sh.bak",
    "bash -c 'exit 1' judge/run.sh",
    "bash /dev/null judge/run.sh",
    "bash --rcfile judge/run.sh -c 'exit 0'",
    "/workspace/judge/run.sh",
  ]) {
    const manifestPath = await writeBenchmark({ judge: { command } });
    const result = await validateBenchmark(manifestPath);

    assert.equal(result.ok, false, command);
    assert.ok(
      result.issues.some((issue) => issue.message === "judge.command must invoke judge/run.sh"),
      command,
    );
  }

  for (const command of [
    "true && judge/run.sh;",
    "sh judge/run.sh",
    "bash -eu judge/run.sh",
    "exec judge/run.sh",
    "exec -- judge/run.sh",
    "env FOO=bar judge/run.sh",
    "env -i judge/run.sh",
    "env -- judge/run.sh",
    "env -i exec -- bash -eu judge/run.sh",
    "bash -eo pipefail judge/run.sh",
    "/benchmark/judge/run.sh",
  ]) {
    const manifestPath = await writeBenchmark({ judge: { command } });
    assert.equal((await validateBenchmark(manifestPath)).ok, true, command);
  }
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
  const dir = dirname(manifestPath);
  const runPath = join(dir, "judge", "run.sh");
  await writeFile(runPath, "#!/bin/sh\npython3 judge.py\n", "utf8");
  await chmod(runPath, 0o755);
  await writeFile(join(dir, "judge.py"), "print('ok')\n", "utf8");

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

test("CLI benchmark validate --build runs docker.prepare and surfaces its failure", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "metabench-validate-build-"));
  await writeBenchmarkAt(
    join(rootDir, "benchmarks", "examples", "demo"),
    { docker: { prepare: "test -f package.json" } },
  );
  const fakeBin = await mkdtemp(join(tmpdir(), "metabench-fake-docker-"));
  const dockerPath = join(fakeBin, "docker");
  await writeFile(
    dockerPath,
    [
      "#!/bin/sh",
      'if [ "$1" = "image" ] && [ "$2" = "inspect" ]; then',
      "  echo sha256:fake",
      "  exit 0",
      "fi",
      'for arg in "$@"; do',
      '  case "$arg" in',
      '    workspace=*) echo "prepare step failed" >&2; exit 42 ;;',
      "  esac",
      "done",
      "exit 0",
      "",
    ].join("\n"),
    "utf8",
  );
  await chmod(dockerPath, 0o755);

  const res = await runCli(
    [
      "--root-dir", rootDir,
      "benchmark",
      "validate",
      "examples/demo",
      "--build",
    ],
    { PATH: `${fakeBin}:${process.env.PATH ?? ""}` },
  );

  assert.equal(res.exitCode, 1, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
  assert.match(`${res.stdout}\n${res.stderr}`, /prepare step failed/);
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

// $METABENCH_INPUTS is supplied by the framework as an answers-stripped copy of
// judge/fixtures.json, because judge.command executes the agent's own code. A
// judge that re-points it at the committed fixtures hands the answer key back,
// and the framework cannot prevent that — so validation must reject it.
test("validation rejects a judge that re-points METABENCH_INPUTS at the fixtures", async () => {
  const manifestPath = await writeBenchmark();
  const runSh = join(dirname(manifestPath), "judge", "run.sh");
  await writeFile(
    runSh,
    '#!/bin/sh\nMETABENCH_INPUTS="$(dirname "$0")/fixtures.json" node judge/respond.cjs ./solve\n',
    "utf8",
  );
  await chmod(runSh, 0o755);

  const result = await validateBenchmark(manifestPath);
  assert.equal(result.ok, false);
  assert.ok(
    result.issues.some(
      (issue) => issue.level === "error" && issue.message.includes("assigns METABENCH_INPUTS"),
    ),
    `expected an answer-masking error, got: ${JSON.stringify(result.issues)}`,
  );
});

test("validation rejects a judge.command that re-points METABENCH_INPUTS", async () => {
  const manifestPath = await writeBenchmark({
    judge: { command: "METABENCH_INPUTS=/benchmark/judge/fixtures.json judge/run.sh" },
  });

  const result = await validateBenchmark(manifestPath);
  assert.equal(result.ok, false);
  assert.ok(
    result.issues.some(
      (issue) => issue.level === "error" && issue.message.startsWith("judge.command assigns METABENCH_INPUTS"),
    ),
    `expected an answer-masking error, got: ${JSON.stringify(result.issues)}`,
  );
});

test("validation rejects METABENCH_INPUTS assignments inside a subshell or command substitution", async () => {
  for (const command of [
    "(METABENCH_INPUTS=/benchmark/judge/fixtures.json node solve.js)",
    "x=$(METABENCH_INPUTS=/benchmark/judge/fixtures.json node solve.js)",
    "x=`METABENCH_INPUTS=/benchmark/judge/fixtures.json node solve.js`",
  ]) {
    const result = await validateBenchmark(await writeBenchmark({ judge: { command } }));
    assert.ok(
      result.issues.some((issue) => issue.message.startsWith("judge.command assigns METABENCH_INPUTS")),
      `expected an answer-masking error for ${command}`,
    );
  }
});

test("validation accepts a judge that uses the framework's METABENCH_INPUTS", async () => {
  const manifestPath = await writeBenchmark();
  const runSh = join(dirname(manifestPath), "judge", "run.sh");
  await writeFile(
    runSh,
    '#!/bin/sh\n# $METABENCH_INPUTS is provided by metabench, already answers-stripped.\n'
      + 'node judge/respond.cjs ./solve\n',
    "utf8",
  );
  await chmod(runSh, 0o755);

  const result = await validateBenchmark(manifestPath);
  assert.equal(
    result.issues.some((issue) => issue.message.includes("assigns METABENCH_INPUTS")),
    false,
  );
});

test("reading METABENCH_INPUTS is fine — only assigning it is the leak", async () => {
  const manifestPath = await writeBenchmark();
  const runSh = join(dirname(manifestPath), "judge", "run.sh");
  await writeFile(
    runSh,
    '#!/bin/sh\ntest -f "$METABENCH_INPUTS" || exit 2\ncat "${METABENCH_INPUTS}" >/dev/null\n',
    "utf8",
  );
  await chmod(runSh, 0o755);

  const result = await validateBenchmark(manifestPath);
  assert.equal(
    result.issues.some((issue) => issue.message.includes("assigns METABENCH_INPUTS")),
    false,
  );
});
