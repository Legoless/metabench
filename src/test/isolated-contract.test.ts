import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { chmod, cp, mkdir, mkdtemp as makeTempDir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { loadManifest } from "../benchmarks/manifest.js";
import { gradeDeferredResults, runBenchmark } from "../runner/orchestrator.js";
import type { CompletionContract } from "../adapters/completion.js";
import type { AdapterRunInput, AdapterRunResult, HarnessAdapter } from "../adapters/types.js";
import type { RunArtifact } from "../results/schema.js";
import { requireDockerFixtureImage } from "./docker-fixture.js";

before(requireDockerFixtureImage);

// Every temp dir this file creates is removed once its tests finish.
const tempDirs: string[] = [];
async function mkdtemp(prefix: string): Promise<string> {
  const dir = await makeTempDir(prefix);
  tempDirs.push(dir);
  return dir;
}
after(() => Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true }))));

class CompletionAdapter implements HarnessAdapter {
  readonly settings = { effort: "not_applicable" as const };
  readonly name = "completion-fixture";
  readonly trusted = true;

  constructor(
    private readonly completion?: CompletionContract,
    private readonly secret?: string,
    private readonly writeOutput = true,
  ) {}

  async describe(): Promise<{ version: string }> {
    return { version: "test" };
  }

  async run(input: AdapterRunInput): Promise<AdapterRunResult> {
    if (this.secret) input.secrets.add(this.secret);
    if (this.writeOutput) {
      await writeFile(join(input.workspaceDir, "answer.txt"), "ok\n", "utf8");
    }
    return {
      exitReason: "success",
      tokensIn: 0,
      tokensOut: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      costUsd: 0,
      wallClockSeconds: 0,
      modelId: "completion-fixture",
      ...(this.completion ? { completion: this.completion } : {}),
    };
  }
}

class DisposalFailureAdapter extends CompletionAdapter {
  constructor(completion: CompletionContract, secret: string) {
    super(completion, secret);
    this.disposeSecret = secret;
  }

  private readonly disposeSecret: string;

  async dispose(): Promise<void> {
    throw new Error(`credential cleanup failed with ${this.disposeSecret}`);
  }
}

class LeakyAdapter implements HarnessAdapter {
  readonly settings = { effort: "not_applicable" as const };
  readonly name = "leaky-fixture";
  readonly trusted = true;
  workspaceDir: string | undefined;

  constructor(
    private readonly secret: string,
    private readonly throws: boolean,
  ) {}

  async describe(): Promise<{ version: string }> {
    return { version: "test" };
  }

  async run(input: AdapterRunInput): Promise<AdapterRunResult> {
    this.workspaceDir = input.workspaceDir;
    input.secrets.add(this.secret);
    const transcript = join(input.env.logDir, "leaky.log");
    await writeFile(transcript, `stdout=${this.secret}\n`, "utf8");
    const sessionsDir = join(input.env.logDir, "sessions");
    await mkdir(sessionsDir, { recursive: true });
    await writeFile(join(sessionsDir, "journal.jsonl"), `session=${this.secret}\n`, "utf8");
    await writeFile(join(input.workspaceDir, "answer.txt"), `workspace=${this.secret}\n`, "utf8");
    if (this.throws) throw new Error(`adapter exploded with ${this.secret}`);
    return {
      exitReason: "agent_error",
      tokensIn: 0,
      tokensOut: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      costUsd: 0,
      wallClockSeconds: 0,
      modelId: `model-${this.secret}`,
      rawTranscriptPath: transcript,
      sessionsPath: sessionsDir,
      completion: { success: false, error: this.secret, outputs: [] },
      completionErrors: [`completion error ${this.secret}`],
      finalMessage: this.secret,
    };
  }
}

class DeniedThenThrowAdapter implements HarnessAdapter {
  readonly settings = { effort: "not_applicable" as const };
  readonly name = "denied-then-throw-fixture";

  async describe(): Promise<{ version: string }> {
    return { version: "test" };
  }

  async run(input: AdapterRunInput): Promise<AdapterRunResult> {
    assert.ok(input.network?.logPath);
    await writeFile(input.network.logPath, "2026-01-01T00:00:00.000Z DENY synthetic\n", "utf8");
    throw new Error("synthetic adapter timeout");
  }
}

async function writeBenchmark(
  opts: {
    noFixtures?: boolean;
    judgeSkippedReason?: string;
    judgeDetails?: Record<string, unknown>;
    judgeCommand?: string;
    initialOutput?: boolean;
    includeWorkspace?: boolean;
    workspaceArtifact?: boolean;
  } = {},
): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "metabench-isolated-contract-"));
  await mkdir(join(dir, "workspace"), { recursive: true });
  await mkdir(join(dir, "judge"), { recursive: true });
  await writeFile(join(dir, "prompt.md"), "Write answer.txt.\n", "utf8");
  await writeFile(join(dir, "Dockerfile"), "FROM node:22-slim\n", "utf8");
  if (opts.initialOutput) {
    await writeFile(join(dir, "workspace", "answer.txt"), "ok\n", "utf8");
  }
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
      ...(opts.workspaceArtifact ? ["fs.writeFileSync('/workspace/built-by-judge', 'graded\\n');"] : []),
      "fs.writeFileSync(process.env.METABENCH_OUT, JSON.stringify({",
      "  duration: 0,",
      "  completion: ok && isolatedOut ? 1 : 0",
      ...(opts.judgeSkippedReason
        ? [`  ,skipped_reason: ${JSON.stringify(opts.judgeSkippedReason)}`]
        : []),
      ...(opts.judgeDetails ? [`  ,details: ${JSON.stringify(opts.judgeDetails)}`] : []),
      "}, null, 2));",
      "",
    ].join("\n"),
    "utf8",
  );
  await chmod(join(dir, "judge", "respond.js"), 0o755);
  await chmod(join(dir, "judge", "judge.js"), 0o755);

  const rootFields: Record<string, unknown> = {
    language: "text",
    output: {
      files: ["answer.txt"],
      ...(opts.includeWorkspace ? { includeWorkspace: true } : {}),
    },
    judge: {
      command: opts.judgeCommand ??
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
  completion: CompletionContract | undefined,
  resultsRoot: string,
  writeOutput = true,
  onHarnessComplete?: (run: RunArtifact) => Promise<void>,
) {
  return runBenchmark({
    loaded: await loadManifest(manifestPath),
    adapter: new CompletionAdapter(completion, undefined, writeOutput),
    resultsRoot,
    metabenchVersion: "test",
    repeat: 1,
    ...(onHarnessComplete ? { onHarnessComplete } : {}),
  });
}

test("harness-returned runCommand is an invalid completion contract", async () => {
  const manifestPath = await writeBenchmark();
  const resultsRoot = await mkdtemp(join(tmpdir(), "metabench-isolated-results-"));
  let harnessSchema: string | undefined;
  let judgeExistedAtHarnessComplete = false;
  const { runs } = await runFixture(
    manifestPath,
    { success: true, outputs: ["answer.txt"], runCommand: "judge/run.sh" },
    resultsRoot,
    true,
    async (run) => {
      harnessSchema = run.schema;
      const entries = await readdir(resultsRoot, { recursive: true });
      judgeExistedAtHarnessComplete = entries.some((entry) => String(entry).endsWith("judge.json"));
    },
  );
  assert.equal(harnessSchema, "metabench/run/v1");
  assert.equal(judgeExistedAtHarnessComplete, false, "weekly snapshot must fire before the judge starts");

  assert.equal(runs[0]!.run_cost.exit_reason, "agent_error");
  assert.equal(runs[0]!.agent_claim.contract_valid, false);
  assert.ok(
    runs[0]!.agent_claim.errors.some((e) => e.includes("runCommand is no longer supported")),
  );
});

test("invalid agent timeout rejects before harness setup or result creation", async (t) => {
  const previous = process.env.METABENCH_AGENT_TIMEOUT_MS;
  process.env.METABENCH_AGENT_TIMEOUT_MS = "invalid";
  t.after(() => {
    if (previous === undefined) delete process.env.METABENCH_AGENT_TIMEOUT_MS;
    else process.env.METABENCH_AGENT_TIMEOUT_MS = previous;
  });

  const manifestPath = await writeBenchmark();
  const loaded = await loadManifest(manifestPath);
  const resultsRoot = await mkdtemp(join(tmpdir(), "metabench-invalid-timeout-"));
  let setupCalled = false;
  const adapter: HarnessAdapter = {
    name: "timeout-fixture",
    settings: { effort: "not_applicable" },
    trusted: true,
    async describe() {
      setupCalled = true;
      return { version: "test" };
    },
    async run() {
      throw new Error("adapter must not run");
    },
  };

  await assert.rejects(
    () => runBenchmark({
      loaded,
      adapter,
      resultsRoot,
      metabenchVersion: "test",
      repeat: 1,
    }),
    /METABENCH_AGENT_TIMEOUT_MS must be a finite number greater than 0/,
  );
  assert.equal(setupCalled, false);
  assert.deepEqual(await readdir(resultsRoot), []);
});

test("static-output benchmarks do not require fixtures", async () => {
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
  assert.deepEqual((runJson.harness as { settings: unknown }).settings, { effort: "not_applicable" });
  assert.deepEqual(runs[0]!.harness.settings, { effort: "not_applicable" });
  assert.equal("correctness" in runJson, false, "judge output must not be copied into run.json");
  assert.deepEqual(judgeJson, { duration: 0, completion: 1 });
  assert.equal((await readdir(repeatDir)).includes("test-result.json"), false);
  assert.equal((runJson.artifacts as { outputs?: string }).outputs, "output");
  assert.equal(await readFile(join(repeatDir, "output", "answer.txt"), "utf8"), "ok\n");
});

test("written required artifacts are graded without a completion contract", async () => {
  const manifestPath = await writeBenchmark({ noFixtures: true });
  const resultsRoot = await mkdtemp(join(tmpdir(), "metabench-isolated-results-"));
  const { runs } = await runFixture(manifestPath, undefined, resultsRoot);

  assert.equal(runs[0]!.correctness.completion, 1);
  assert.equal(runs[0]!.correctness.skipped_reason, undefined);
  assert.equal(runs[0]!.agent_claim.contract_present, false);
  assert.equal(runs[0]!.run_cost.exit_reason, "agent_error");
});

test("unchanged starter outputs are not salvaged without a valid completion contract", async () => {
  const manifestPath = await writeBenchmark({ noFixtures: true, initialOutput: true });
  const resultsRoot = await mkdtemp(join(tmpdir(), "metabench-isolated-results-"));
  const { runs } = await runFixture(manifestPath, undefined, resultsRoot, false);

  assert.equal(runs[0]!.correctness.completion, 0);
  assert.equal(
    runs[0]!.correctness.skipped_reason,
    "no gradable output was added or modified by the agent",
  );
  assert.equal(runs[0]!.run_cost.exit_reason, "agent_error");
});

test("failure completion contract is valid and scored as agent failure", async () => {
  const manifestPath = await writeBenchmark();
  const resultsRoot = await mkdtemp(join(tmpdir(), "metabench-isolated-results-"));
  const { runs, resultDir } = await runFixture(
    manifestPath,
    { success: false, error: "solver crashed", outputs: [] },
    resultsRoot,
  );

  assert.equal(runs[0]!.run_cost.exit_reason, "agent_error");
  assert.equal(runs[0]!.correctness.completion, 1);
  assert.equal(runs[0]!.agent_claim.contract_valid, true);
  assert.equal(runs[0]!.agent_claim.success, false);
  assert.equal(runs[0]!.agent_claim.error, "solver crashed");
  // agent_error deletes the workspace; the declared output survives in output/.
  assert.equal(runs[0]!.artifacts.outputs, "output");
  assert.equal(await readFile(join(resultDir, "0", "output", "answer.txt"), "utf8"), "ok\n");
});

test("known credentials are absent from all persisted repeat artifacts", async () => {
  const secret = "fake-persisted-secret-token";
  const manifestPath = await writeBenchmark();
  const resultsRoot = await mkdtemp(join(tmpdir(), "metabench-secret-results-"));
  const { resultDir } = await runBenchmark({
    loaded: await loadManifest(manifestPath),
    adapter: new LeakyAdapter(secret, false),
    resultsRoot,
    metabenchVersion: "test",
    repeat: 1,
  });
  const persisted = await readTreeText(resultDir);
  assert.equal(persisted.includes(secret), false);
  assert.match(persisted, /\[REDACTED\]/);
  const run = JSON.parse(await readFile(join(resultDir, "0", "run.json"), "utf8")) as {
    artifacts: { transcript?: string; sessions?: string };
  };
  assert.equal(run.artifacts.transcript, "leaky.log", "artifact paths must not persist absolute host paths");
  assert.equal(run.artifacts.sessions, "sessions", "session artifact paths must stay repeat-relative");
  assert.equal(
    await readFile(join(resultDir, "0", "sessions", "journal.jsonl"), "utf8"),
    "session=[REDACTED]\n",
    "persisted sessions/ copies must be redacted",
  );
  assert.equal(
    await readFile(join(resultDir, "0", "output", "answer.txt"), "utf8"),
    "workspace=[REDACTED]\n",
    "persisted output/ copies must be redacted",
  );
});

test("declared outputs survive a later infra error, redacted", async () => {
  const secret = "fake-infra-output-secret";
  // exits 0 without writing $METABENCH_OUT: a host-side failure after the output copy
  const manifestPath = await writeBenchmark({ judgeCommand: "true" });
  const loaded = await loadManifest(manifestPath);
  const resultsRoot = await mkdtemp(join(tmpdir(), "metabench-output-infra-"));
  await assert.rejects(
    () => runBenchmark({
      loaded,
      adapter: new LeakyAdapter(secret, false),
      resultsRoot,
      metabenchVersion: "test",
      repeat: 1,
    }),
    /all 1 repeat/,
  );
  const [runId] = await readdir(resultsRoot);
  assert.ok(runId);
  const repeatDir = join(resultsRoot, runId, "contract", "isolated", "0");
  const run = JSON.parse(await readFile(join(repeatDir, "run.json"), "utf8")) as {
    run_cost: { exit_reason: string };
    artifacts: { outputs?: string };
  };
  assert.equal(run.run_cost.exit_reason, "infra_error");
  assert.equal(run.artifacts.outputs, "output");
  assert.equal(await readFile(join(repeatDir, "output", "answer.txt"), "utf8"), "workspace=[REDACTED]\n");
  assert.equal((await readTreeText(resultsRoot)).includes(secret), false);
});

test("credential-home disposal failure prevents an otherwise successful run", async () => {
  const secret = "fake-disposal-secret";
  const manifestPath = await writeBenchmark({ noFixtures: true });
  const loaded = await loadManifest(manifestPath);
  const resultsRoot = await mkdtemp(join(tmpdir(), "metabench-disposal-failure-"));
  await assert.rejects(
    () => runBenchmark({
      loaded,
      adapter: new DisposalFailureAdapter({ success: true, outputs: ["answer.txt"] }, secret),
      resultsRoot,
      metabenchVersion: "test",
      repeat: 1,
    }),
    (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      assert.match(message, /credential-home cleanup failed/);
      assert.doesNotMatch(message, new RegExp(secret));
      return true;
    },
  );
  const persisted = await readTreeText(resultsRoot);
  assert.equal(persisted.includes(secret), false);
});

test("judge strings are redacted before they enter returned runs or persisted reports", async () => {
  const secret = "fake-judge-secret-token";
  // details keys are judge-chosen too (e.g. built from agent-authored file names)
  const manifestPath = await writeBenchmark({ judgeSkippedReason: secret, judgeDetails: { [secret]: 1, v: secret } });
  const resultsRoot = await mkdtemp(join(tmpdir(), "metabench-secret-judge-"));
  const result = await runBenchmark({
    loaded: await loadManifest(manifestPath),
    adapter: new CompletionAdapter({ success: true, outputs: ["answer.txt"] }, secret),
    resultsRoot,
    metabenchVersion: "test",
    repeat: 1,
  });

  assert.equal(result.runs[0]!.correctness.skipped_reason, "[REDACTED]");
  assert.deepEqual(result.runs[0]!.correctness.details, { "[REDACTED]": 1, v: "[REDACTED]" });
  const persisted = await readTreeText(result.resultDir);
  assert.equal(persisted.includes(secret), false);
  assert.match(persisted, /\[REDACTED\]/);
});

test("judge exit 125 and daemon-like stderr remain an agent failure after verified execution", async () => {
  const manifestPath = await writeBenchmark({
    judgeCommand:
      'node -e "console.error(\'Cannot connect to the Docker daemon\'); process.exit(125)"',
  });
  const resultsRoot = await mkdtemp(join(tmpdir(), "metabench-infra-spoof-"));
  const result = await runBenchmark({
    loaded: await loadManifest(manifestPath),
    adapter: new CompletionAdapter({ success: true, outputs: ["answer.txt"] }),
    resultsRoot,
    metabenchVersion: "test",
    repeat: 1,
  });

  assert.equal(result.runs[0]!.run_cost.exit_reason, "agent_error");
  assert.equal(result.runs[0]!.correctness.completion, 0);
  await assert.rejects(() => readFile(join(result.resultDir, "0", "error.json")), /ENOENT/);
});

test("infra-error workspaces are sanitized before they are preserved", async () => {
  const secret = "fake-failed-workspace-secret";
  const manifestPath = await writeBenchmark();
  const loaded = await loadManifest(manifestPath);
  const resultsRoot = await mkdtemp(join(tmpdir(), "metabench-secret-failure-"));
  await assert.rejects(
    () => runBenchmark({
      loaded,
      adapter: new LeakyAdapter(secret, true),
      resultsRoot,
      metabenchVersion: "test",
      repeat: 1,
    }),
    /all 1 repeat/,
  );
  const persisted = await readTreeText(resultsRoot);
  assert.equal(persisted.includes(secret), false);
  assert.match(persisted, /\[REDACTED\]/);
  assert.match(persisted, /workspace=\[REDACTED\]/);
  assert.match(persisted, /"cost_usd_available": false/);
});

test("adapter failure preserves proxy denials in its infra artifact and progress", async (t) => {
  const manifestPath = await writeBenchmark();
  const loaded = await loadManifest(manifestPath);
  const resultsRoot = await mkdtemp(join(tmpdir(), "metabench-proxy-denied-failure-"));
  const stderrWrite = t.mock.method(process.stderr, "write", () => true);

  await assert.rejects(
    () => runBenchmark({
      loaded,
      adapter: new DeniedThenThrowAdapter(),
      resultsRoot,
      metabenchVersion: "test",
      repeat: 1,
    }),
    /all 1 repeat/,
  );

  const [runId] = await readdir(resultsRoot);
  assert.ok(runId);
  const run = JSON.parse(
    await readFile(join(resultsRoot, runId, "contract", "isolated", "0", "run.json"), "utf8"),
  ) as { execution: { network: { proxy_denied: number } }; harness: { settings: unknown } };
  assert.equal(run.execution.network.proxy_denied, 1);
  assert.deepEqual(run.harness.settings, { effort: "not_applicable" });
  const progress = stderrWrite.mock.calls.map((call) => String(call.arguments[0])).join("");
  assert.match(progress, /failed \(infra_error\).*WARNING proxy_denied=1/);
});

test("explicitly retained workspaces are sanitized before the run returns", async (t) => {
  const previous = process.env.METABENCH_KEEP_WORKSPACE;
  process.env.METABENCH_KEEP_WORKSPACE = "1";
  t.after(() => {
    if (previous === undefined) delete process.env.METABENCH_KEEP_WORKSPACE;
    else process.env.METABENCH_KEEP_WORKSPACE = previous;
  });

  const secret = "fake-retained-workspace-secret";
  const manifestPath = await writeBenchmark();
  const resultsRoot = await mkdtemp(join(tmpdir(), "metabench-secret-retained-"));
  const adapter = new LeakyAdapter(secret, false);
  await runBenchmark({
    loaded: await loadManifest(manifestPath),
    adapter,
    resultsRoot,
    metabenchVersion: "test",
    repeat: 1,
  });
  assert.ok(adapter.workspaceDir);
  const retainedRoot = join(adapter.workspaceDir, "..");
  t.after(() => rm(retainedRoot, { recursive: true, force: true }));
  const persisted = await readTreeText(retainedRoot);
  assert.equal(persisted.includes(secret), false);
  assert.match(persisted, /workspace=\[REDACTED\]/);
});

test("a graded repeat keeps harness outputs and the judge workspace", async () => {
  const manifestPath = await writeBenchmark({ workspaceArtifact: true });
  const resultsRoot = await mkdtemp(join(tmpdir(), "metabench-judge-artifacts-"));
  const { runs, resultDir } = await runBenchmark({
    loaded: await loadManifest(manifestPath),
    adapter: new CompletionAdapter({ success: true, outputs: ["answer.txt"] }),
    resultsRoot,
    metabenchVersion: "test",
    repeat: 1,
  });
  const repeatDir = join(resultDir, "0");
  assert.equal(await readFile(join(repeatDir, "output", "answer.txt"), "utf8"), "ok\n");
  assert.equal(await readFile(join(repeatDir, "judge", "built-by-judge"), "utf8"), "graded\n");
  assert.equal(runs[0]!.artifacts.judge_workspace, "judge");
  assert.equal(runs[0]!.correctness.completion, 1);
});

test("skip-judge saves the harness output and gradeDeferredResults scores it later", async () => {
  const manifestPath = await writeBenchmark({ includeWorkspace: true, workspaceArtifact: true });
  const sourceDir = dirname(manifestPath);
  const roots = await mkdtemp(join(tmpdir(), "metabench-grade-roots-"));
  await cp(sourceDir, join(roots, "contract", "isolated"), { recursive: true });
  const resultsRoot = await mkdtemp(join(tmpdir(), "metabench-skip-judge-"));
  const deferred = await runBenchmark({
    loaded: await loadManifest(manifestPath),
    adapter: new CompletionAdapter({ success: true, outputs: ["answer.txt"] }),
    resultsRoot,
    metabenchVersion: "test",
    repeat: 1,
    skipJudge: true,
  });
  assert.equal(deferred.judgeDeferred, true);
  assert.equal(deferred.summary, undefined);
  assert.equal(deferred.runs.length, 0);
  const repeatDir = join(deferred.resultDir, "0");
  assert.equal(await readFile(join(repeatDir, "output", "answer.txt"), "utf8"), "ok\n");
  assert.equal(await readFile(join(repeatDir, "workspace", "work", "answer.txt"), "utf8"), "ok\n");
  await assert.rejects(readFile(join(repeatDir, "judge.json"), "utf8"));

  const graded = await gradeDeferredResults(resultsRoot, [roots]);
  assert.equal(graded.length, 1);
  assert.equal(graded[0]!.correctness.completion, 1);
  assert.equal(graded[0]!.artifacts.judge_workspace, "judge");
  assert.equal(await readFile(join(repeatDir, "judge", "built-by-judge"), "utf8"), "graded\n");
  const run = JSON.parse(await readFile(join(repeatDir, "run.json"), "utf8")) as {
    artifacts: { judge_workspace?: string };
    run_cost: { exit_reason: string };
  };
  assert.equal(run.artifacts.judge_workspace, "judge");
  assert.equal(run.run_cost.exit_reason, "success");

  const saved = { host: process.env.DOCKER_HOST, context: process.env.DOCKER_CONTEXT };
  process.env.DOCKER_HOST = "unix:///nonexistent/metabench-grade-empty.sock";
  delete process.env.DOCKER_CONTEXT;
  try {
    assert.deepEqual(await gradeDeferredResults(resultsRoot, [roots]), []);
  } finally {
    if (saved.host === undefined) delete process.env.DOCKER_HOST;
    else process.env.DOCKER_HOST = saved.host;
    if (saved.context === undefined) delete process.env.DOCKER_CONTEXT;
    else process.env.DOCKER_CONTEXT = saved.context;
  }
});

async function readTreeText(root: string): Promise<string> {
  const chunks: string[] = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) chunks.push(await readTreeText(path));
    else if (entry.isFile()) chunks.push(await readFile(path, "utf8"));
  }
  return chunks.join("\n");
}
