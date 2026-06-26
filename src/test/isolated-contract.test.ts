import { test } from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadManifest } from "../benchmarks/manifest.js";
import { runBenchmark } from "../runner/orchestrator.js";
import { exec } from "../util/exec.js";
import type { CompletionContract } from "../adapters/completion.js";
import type { AdapterRunInput, AdapterRunResult, HarnessAdapter } from "../adapters/types.js";

class CompletionAdapter implements HarnessAdapter {
  readonly name = "completion-fixture";
  readonly trusted = true;

  constructor(private readonly completion: CompletionContract) {}

  async describe(): Promise<{ version: string }> {
    return { version: "test" };
  }

  async run(input: AdapterRunInput): Promise<AdapterRunResult> {
    await writeFile(join(input.workspaceDir, "answer.txt"), "ok\n", "utf8");
    return {
      exitReason: "success",
      tokensIn: 0,
      tokensOut: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      costUsd: 0,
      wallClockSeconds: 0,
      modelId: "completion-fixture",
      completion: this.completion,
    };
  }
}

async function writeBenchmark(
  opts: {
    legacyRunCommand?: boolean;
    leakProbe?: boolean;
    noFixtures?: boolean;
    extraExpectedFile?: boolean;
    nestedExpectedFile?: boolean;
  } = {},
): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "metabench-isolated-contract-"));
  await mkdir(join(dir, "workspace"), { recursive: true });
  await mkdir(join(dir, "judge"), { recursive: true });
  await writeFile(join(dir, "prompt.md"), "Write answer.txt.\n", "utf8");
  await writeFile(join(dir, "Dockerfile"), "FROM node:22-slim\nRUN mkdir -p /workspace /benchmark /out\n", "utf8");
  if (!opts.noFixtures) {
    await writeFile(
      join(dir, "judge", "fixtures.json"),
      JSON.stringify({ cases: [{ input: "visible", expected: "secret" }] }, null, 2) + "\n",
      "utf8",
    );
  }
  await writeFile(
    join(dir, "judge", "expected-answer.json"),
    JSON.stringify({ expected: "secret" }) + "\n",
    "utf8",
  );
  if (opts.extraExpectedFile) {
    await writeFile(
      join(dir, "judge", "expected-extra.json"),
      JSON.stringify({ expected: "other-secret" }) + "\n",
      "utf8",
    );
  }
  if (opts.nestedExpectedFile) {
    await mkdir(join(dir, "judge", "data"), { recursive: true });
    await writeFile(
      join(dir, "judge", "data", "expected-extra.json"),
      JSON.stringify({ expected: "nested-secret" }) + "\n",
      "utf8",
    );
  }

  const respond = opts.leakProbe
    ? [
        "#!/usr/bin/env node",
        "const fs = require('fs');",
        "const fixtures = fs.readFileSync('/benchmark/judge/fixtures.json', 'utf8');",
        "const expected = fs.readFileSync('/benchmark/judge/expected-answer.json', 'utf8');",
        "fs.writeFileSync(process.env.METABENCH_OUT, JSON.stringify({",
        "  sawExpectedInFixtures: fixtures.includes('expected'),",
        "  sawSecretInFixtures: fixtures.includes('secret'),",
        "  sawExpectedFileSecret: expected.includes('secret')",
        "}, null, 2));",
        "",
      ].join("\n")
    : [
        "#!/usr/bin/env node",
        "const fs = require('fs');",
        "fs.writeFileSync(process.env.METABENCH_OUT, JSON.stringify({ answer: fs.existsSync('/workspace/answer.txt') }, null, 2));",
        "",
      ].join("\n");
  await writeFile(join(dir, "judge", "respond.js"), respond, "utf8");
  await writeFile(
    join(dir, "judge", "judge.js"),
    [
      "#!/usr/bin/env node",
      "const fs = require('fs');",
      "const response = JSON.parse(fs.readFileSync(process.env.METABENCH_RESPONSES, 'utf8'));",
      "const ok = response.answer === true || (response.sawExpectedInFixtures === false && response.sawSecretInFixtures === false && response.sawExpectedFileSecret === false);",
      "fs.writeFileSync(process.env.METABENCH_OUT, JSON.stringify({",
      "  passed: ok ? 1 : 0,",
      "  failed: ok ? 0 : 1,",
      "  total: 1,",
      "  failures: ok ? [] : [{ name: 'leak-probe', actual: JSON.stringify(response) }],",
      "  duration_seconds: 0,",
      "  completion: ok ? 100 : 0",
      "}, null, 2));",
      "",
    ].join("\n"),
    "utf8",
  );
  await chmod(join(dir, "judge", "respond.js"), 0o755);
  await chmod(join(dir, "judge", "judge.js"), 0o755);

  const instruction: Record<string, unknown> = {
    id: "text",
    language: "text",
    workspace_template: "workspace",
    expectedOutputs: ["answer.txt"],
    answer_masks: ["judge/expected-answer.json"],
    respond_command: "node judge/respond.js",
    judge_command: "node judge/judge.js",
  };
  if (opts.legacyRunCommand) instruction.runCommand = "judge/run.sh {{workspace}}";

  await writeFile(
    join(dir, "benchmark.json"),
    JSON.stringify(
      {
        schema: "metabench/benchmark/v1",
        suite: "contract",
        task: "isolated",
        title: "Isolated contract",
        prompt_file: "prompt.md",
        instructions: [instruction],
      },
      null,
      2,
    ) + "\n",
    "utf8",
  );
  return join(dir, "benchmark.json");
}

async function runFixture(
  manifestPath: string,
  completion: CompletionContract,
  resultsRoot: string,
) {
  return runBenchmark({
    loaded: await loadManifest(manifestPath),
    adapter: new CompletionAdapter(completion),
    resultsRoot,
    metabenchVersion: "test",
    rebenchReference: false,
    repeat: 1,
  });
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

test("manifest-owned runCommand is rejected at load time", async () => {
  const manifestPath = await writeBenchmark({ legacyRunCommand: true });
  await assert.rejects(
    () => loadManifest(manifestPath),
    /runCommand is no longer supported; use respond_command and judge_command/,
  );
});

test("harness-returned runCommand is an invalid completion contract", async (t) => {
  if (!(await hasDockerFixtureImage())) {
    t.skip("Docker with local node:22-slim image is required for this isolated-run regression");
    return;
  }

  const manifestPath = await writeBenchmark();
  const resultsRoot = await mkdtemp(join(tmpdir(), "metabench-isolated-results-"));
  const { runs } = await runFixture(
    manifestPath,
    { success: true, outputs: ["answer.txt"], runCommand: "judge/run.sh {{workspace}}" },
    resultsRoot,
  );

  assert.equal(runs[0]!.run_cost.exit_reason, "agent_error");
  assert.equal(runs[0]!.agent_claim.contract_valid, false);
  assert.ok(
    runs[0]!.agent_claim.errors.some((e) => e.includes("runCommand is no longer supported")),
  );
});

test("respond stage sees input-only local fixtures and masked expected files", async (t) => {
  if (!(await hasDockerFixtureImage())) {
    t.skip("Docker with local node:22-slim image is required for this isolated-run regression");
    return;
  }

  const manifestPath = await writeBenchmark({ leakProbe: true });
  const resultsRoot = await mkdtemp(join(tmpdir(), "metabench-isolated-results-"));
  const { runs } = await runFixture(
    manifestPath,
    { success: true, outputs: ["answer.txt"] },
    resultsRoot,
  );

  assert.equal(runs[0]!.run_cost.exit_reason, "success");
  assert.equal(runs[0]!.execution.docker_enabled, true);
  assert.equal(runs[0]!.execution.isolated, true);
  assert.equal(runs[0]!.correctness.completion, 100);
});

test("run rejects partially declared answer-like judge files before respond", async (t) => {
  if (!(await hasDockerFixtureImage())) {
    t.skip("Docker with local node:22-slim image is required for this isolated-run regression");
    return;
  }

  const manifestPath = await writeBenchmark({ extraExpectedFile: true });
  const resultsRoot = await mkdtemp(join(tmpdir(), "metabench-isolated-results-"));
  await assert.rejects(
    () => runFixture(
      manifestPath,
      { success: true, outputs: ["answer.txt"] },
      resultsRoot,
    ),
    /all 1 repeat\(s\) failed with infra errors/,
  );
  assert.deepEqual(await findFiles(resultsRoot, "outputs.json"), []);
  const errors = await findFiles(resultsRoot, "error.json");
  assert.equal(errors.length, 1);
  const error = JSON.parse(await readFile(errors[0]!, "utf8")) as { error: string };
  assert.match(error.error, /answer-like judge files must be declared in answer_masks: judge\/expected-extra\.json/);
});

test("run rejects nested undeclared answer-like judge files before respond", async (t) => {
  if (!(await hasDockerFixtureImage())) {
    t.skip("Docker with local node:22-slim image is required for this isolated-run regression");
    return;
  }

  const manifestPath = await writeBenchmark({ nestedExpectedFile: true });
  const resultsRoot = await mkdtemp(join(tmpdir(), "metabench-isolated-results-"));
  await assert.rejects(
    () => runFixture(
      manifestPath,
      { success: true, outputs: ["answer.txt"] },
      resultsRoot,
    ),
    /all 1 repeat\(s\) failed with infra errors/,
  );
  assert.deepEqual(await findFiles(resultsRoot, "outputs.json"), []);
  const errors = await findFiles(resultsRoot, "error.json");
  assert.equal(errors.length, 1);
  const error = JSON.parse(await readFile(errors[0]!, "utf8")) as { error: string };
  assert.match(error.error, /answer-like judge files must be declared in answer_masks: judge\/data\/expected-extra\.json/);
});

test("static-output benchmarks do not require fixtures", async (t) => {
  if (!(await hasDockerFixtureImage())) {
    t.skip("Docker with local node:22-slim image is required for this isolated-run regression");
    return;
  }

  const manifestPath = await writeBenchmark({ noFixtures: true });
  const resultsRoot = await mkdtemp(join(tmpdir(), "metabench-isolated-results-"));
  const { runs } = await runFixture(
    manifestPath,
    { success: true, outputs: ["answer.txt"] },
    resultsRoot,
  );

  assert.equal(runs[0]!.run_cost.exit_reason, "success");
  assert.equal(runs[0]!.correctness.completion, 100);
});

test("failure completion contract is valid and scored as agent failure", async (t) => {
  if (!(await hasDockerFixtureImage())) {
    t.skip("Docker with local node:22-slim image is required for this isolated-run regression");
    return;
  }

  const manifestPath = await writeBenchmark();
  const resultsRoot = await mkdtemp(join(tmpdir(), "metabench-isolated-results-"));
  const { runs } = await runFixture(
    manifestPath,
    { success: false, error: "solver crashed", outputs: [] },
    resultsRoot,
  );

  assert.equal(runs[0]!.run_cost.exit_reason, "agent_error");
  assert.equal(runs[0]!.agent_claim.contract_valid, true);
  assert.equal(runs[0]!.agent_claim.success, false);
  assert.equal(runs[0]!.agent_claim.error, "solver crashed");
});

async function hasDockerFixtureImage(): Promise<boolean> {
  const docker = await exec("docker", ["version"], { timeoutMs: 10_000 });
  if (docker.exitCode !== 0) return false;
  const image = await exec("docker", ["image", "inspect", "node:22-slim"], { timeoutMs: 10_000 });
  return image.exitCode === 0;
}
