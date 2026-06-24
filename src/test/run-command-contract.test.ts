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

async function writeBenchmark(opts: { runCommand?: string; docker?: boolean }): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "metabench-run-command-contract-"));
  await mkdir(join(dir, "workspace"), { recursive: true });
  await mkdir(join(dir, "judge"), { recursive: true });
  await writeFile(join(dir, "prompt.md"), "Write answer.txt.\n", "utf8");
  await writeFile(
    join(dir, "judge", "run.sh"),
    [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      "printf '{\"passed\":1,\"failed\":0,\"total\":1,\"failures\":[]}\\n' > \"$METABENCH_OUT\"",
      "",
    ].join("\n"),
    "utf8",
  );
  await chmod(join(dir, "judge", "run.sh"), 0o755);
  if (opts.docker) {
    await writeFile(
      join(dir, "Dockerfile"),
      "FROM node:22-slim\nRUN mkdir -p /workspace /benchmark /out\n",
      "utf8",
    );
  }

  const instruction: Record<string, unknown> = {
    id: "text",
    language: "text",
    workspace_template: "workspace",
    expectedOutputs: ["answer.txt"],
  };
  if (opts.runCommand) instruction.runCommand = opts.runCommand;

  await writeFile(
    join(dir, "benchmark.json"),
    JSON.stringify(
      {
        schema: "metabench/benchmark/v1",
        suite: "contract",
        task: "run-command",
        title: "Run command contract",
        prompt_file: "prompt.md",
        docker: opts.docker
          ? { enabled: true, dockerfile: "Dockerfile" }
          : { enabled: false },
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
  docker = false,
) {
  return runBenchmark({
    loaded: await loadManifest(manifestPath),
    adapter: new CompletionAdapter(completion),
    resultsRoot,
    metabenchVersion: "test",
    rebenchReference: false,
    repeat: 1,
    docker,
  });
}

test("benchmark-owned runCommand rejects harness-returned runCommand", async () => {
  const manifestPath = await writeBenchmark({ runCommand: "judge/run.sh {{workspace}}" });
  const resultsRoot = await mkdtemp(join(tmpdir(), "metabench-run-command-results-"));
  const { runs } = await runFixture(
    manifestPath,
    { success: true, outputs: ["answer.txt"], runCommand: "judge/run.sh {{workspace}}" },
    resultsRoot,
  );

  assert.equal(runs[0]!.run_cost.exit_reason, "agent_error");
  assert.equal(runs[0]!.agent_claim.contract_valid, false);
  assert.ok(
    runs[0]!.agent_claim.errors.some((e) =>
      e.includes("runCommand must be omitted because the benchmark instruction already specifies it"),
    ),
  );
});

test("failure completion contract is valid and scored as agent failure", async () => {
  const manifestPath = await writeBenchmark({ runCommand: "judge/run.sh {{workspace}}" });
  const resultsRoot = await mkdtemp(join(tmpdir(), "metabench-run-command-results-"));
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

test("harness-provided runCommand succeeds in clean Docker grading", async (t) => {
  if (!(await hasDockerFixtureImage())) {
    t.skip("Docker with local node:22-slim image is required for this positive-path regression");
    return;
  }

  const manifestPath = await writeBenchmark({ docker: true });
  const resultsRoot = await mkdtemp(join(tmpdir(), "metabench-run-command-results-"));
  const { runs } = await runFixture(
    manifestPath,
    {
      success: true,
      outputs: ["answer.txt"],
      runCommand:
        "test -f {{workspace}}/answer.txt && " +
        "printf '{\"passed\":1,\"failed\":0,\"total\":1,\"failures\":[]}\\n' > \"$METABENCH_OUT\"",
    },
    resultsRoot,
    true,
  );

  assert.equal(runs[0]!.run_cost.exit_reason, "success");
  assert.equal(runs[0]!.execution.docker_enabled, true);
  assert.equal(runs[0]!.correctness.completion, 100);
  assert.equal(runs[0]!.agent_claim.runCommand?.startsWith("test -f {{workspace}}/answer.txt"), true);
});

test("harness-provided runCommand requires clean Docker grading", async () => {
  const manifestPath = await writeBenchmark({});
  const resultsRoot = await mkdtemp(join(tmpdir(), "metabench-run-command-results-"));

  await assert.rejects(
    () =>
      runFixture(
        manifestPath,
        { success: true, outputs: ["answer.txt"], runCommand: "judge/run.sh {{workspace}}" },
        resultsRoot,
      ),
    /all 1 repeat\(s\) failed with infra errors/,
  );

  const errorJson = await findErrorJson(resultsRoot);
  assert.match(
    await readFile(errorJson, "utf8"),
    /harness-provided runCommand requires a clean Docker grading stage/,
  );
});

async function hasDockerFixtureImage(): Promise<boolean> {
  const docker = await exec("docker", ["version"], { timeoutMs: 10_000 });
  if (docker.exitCode !== 0) return false;
  const image = await exec("docker", ["image", "inspect", "node:22-slim"], { timeoutMs: 10_000 });
  return image.exitCode === 0;
}

async function findErrorJson(dir: string): Promise<string> {
  for await (const path of walk(dir)) {
    if (path.endsWith("/error.json")) return path;
  }
  throw new Error(`no error.json found under ${dir}`);
}

async function* walk(dir: string): AsyncGenerator<string> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      yield* walk(path);
    } else {
      yield path;
    }
  }
}
