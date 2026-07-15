import { test } from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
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
    noFixtures?: boolean;
  } = {},
): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "metabench-isolated-contract-"));
  await mkdir(join(dir, "workspace"), { recursive: true });
  await mkdir(join(dir, "judge"), { recursive: true });
  await writeFile(join(dir, "prompt.md"), "Write answer.txt.\n", "utf8");
  await writeFile(join(dir, "Dockerfile"), "FROM node:22-slim\n", "utf8");
  if (!opts.noFixtures) {
    await writeFile(
      join(dir, "judge", "fixtures.json"),
      JSON.stringify({ cases: [{ input: "visible", expected: "secret" }] }, null, 2) + "\n",
      "utf8",
    );
  }
  const respond = [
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
      "const ok = response.answer === true;",
      "const isolatedOut = !fs.existsSync('/out/run.json');",
      "fs.writeFileSync(process.env.METABENCH_OUT, JSON.stringify({",
      "  duration: 0,",
      "  completion: ok && isolatedOut ? 1 : 0",
      "}, null, 2));",
      "",
    ].join("\n"),
    "utf8",
  );
  await chmod(join(dir, "judge", "respond.js"), 0o755);
  await chmod(join(dir, "judge", "judge.js"), 0o755);

  const rootFields: Record<string, unknown> = {
    language: "text",
    output: { files: ["answer.txt"] },
    judge: {
      command:
        'export METABENCH_RESPONSES=/tmp/mb_responses.json; ( set -e; export METABENCH_OUT="$METABENCH_RESPONSES"; node judge/respond.js ) && ( set -e; node judge/judge.js )',
    },
  };

  await writeFile(
    join(dir, "benchmark.json"),
    JSON.stringify(
      {
        suite: "contract",
        id: "isolated",
        title: "Isolated contract",
        ...rootFields,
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
    repeat: 1,
  });
}

test("harness-returned runCommand is an invalid completion contract", async (t) => {
  if (!(await hasDockerFixtureImage())) {
    t.skip("Docker with local node:22-slim image is required for this isolated-run regression");
    return;
  }

  const manifestPath = await writeBenchmark();
  const resultsRoot = await mkdtemp(join(tmpdir(), "metabench-isolated-results-"));
  const { runs } = await runFixture(
    manifestPath,
    { success: true, outputs: ["answer.txt"], runCommand: "judge/run.sh" },
    resultsRoot,
  );

  assert.equal(runs[0]!.run_cost.exit_reason, "agent_error");
  assert.equal(runs[0]!.agent_claim.contract_valid, false);
  assert.ok(
    runs[0]!.agent_claim.errors.some((e) => e.includes("runCommand is no longer supported")),
  );
});

test("static-output benchmarks do not require fixtures", async (t) => {
  if (!(await hasDockerFixtureImage())) {
    t.skip("Docker with local node:22-slim image is required for this isolated-run regression");
    return;
  }

  const manifestPath = await writeBenchmark({ noFixtures: true });
  const resultsRoot = await mkdtemp(join(tmpdir(), "metabench-isolated-results-"));
  const { runs, resultDir } = await runFixture(
    manifestPath,
    { success: true, outputs: ["answer.txt"] },
    resultsRoot,
  );

  assert.equal(runs[0]!.run_cost.exit_reason, "success");
  assert.equal(runs[0]!.correctness.completion, 1);
  assert.deepEqual(runs[0]!.execution.network, {
    mode: "model-apis",
    enforcement: "host",
    enforced: false,
    allow: [],
    proxy_denied: 0,
  });

  const repeatDir = join(resultDir, "0");
  const runJson = JSON.parse(await readFile(join(repeatDir, "run.json"), "utf8")) as Record<string, unknown>;
  const judgeJson = JSON.parse(await readFile(join(repeatDir, "judge.json"), "utf8")) as Record<string, unknown>;
  assert.equal(runJson.schema, "metabench/run/v1");
  assert.equal("correctness" in runJson, false, "judge output must not be copied into run.json");
  assert.deepEqual(judgeJson, { duration: 0, completion: 1 });
  assert.equal((await readdir(repeatDir)).includes("test-result.json"), false);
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
