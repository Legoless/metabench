import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { DockerMount, Instruction } from "../benchmarks/manifest.js";
import type { ExecResult } from "../util/exec.js";
import {
  assertStageExit,
  expandCommand,
  parseOutput,
  planStage,
  StageError,
  STAGE_TIMEOUTS_MS,
  stageTimeoutMs,
  type StageIsolation,
  type StagePlan,
  type StagePlanRequest,
} from "../runner/stage.js";
import { TestResultSchema } from "../results/schema.js";

const BENCHMARK_DIR = "/host/benchmarks/suite/task";
const WORKSPACE_DIR = "/host/tmp/workspace-abc123";
const MASK_DIR = "/host/tmp/mask-empty";
const MASK_FILE = "/host/tmp/mask-empty-file";
const OUT_PATH = "/host/tmp/repeat-0/test-result.json";

function makeRequest(overrides: Partial<StagePlanRequest> = {}): StagePlanRequest {
  return {
    benchmarkDir: BENCHMARK_DIR,
    hostWorkspaceDir: WORKSPACE_DIR,
    commandTemplate: "bash {{workspace}}/run.sh",
    outPath: OUT_PATH,
    extraEnv: {},
    isolation: {},
    extraMounts: [],
    extraRunArgs: [],
    maskDir: MASK_DIR,
    maskFile: MASK_FILE,
    ...overrides,
  };
}

const RESPOND_ISOLATION: StageIsolation = {
  mountWorkspace: true,
  mountShared: false,
  maskReference: true,
  networkNone: true,
};

const JUDGE_ISOLATION: StageIsolation = {
  mountWorkspace: false,
  mountShared: true,
  networkNone: true,
};

function findMount(plan: StagePlan, container: string): DockerMount {
  const mount = plan.mounts.find((m) => m.container === container);
  assert.ok(mount, `expected a mount at ${container}, got: ${JSON.stringify(plan.mounts)}`);
  return mount;
}

function execResult(overrides: Partial<ExecResult> = {}): ExecResult {
  return {
    exitCode: 0,
    signal: null,
    stdout: "",
    stderr: "",
    timedOut: false,
    wallClockMs: 1234,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// (1) respond profile — the agent sandbox must hold no answers and no network.
// ---------------------------------------------------------------------------

test("respond profile never mounts /_shared", () => {
  const plan = planStage(makeRequest({ isolation: RESPOND_ISOLATION }));
  assert.equal(
    plan.mounts.find((m) => m.container === "/_shared"),
    undefined,
  );
});

test("respond profile masks /benchmark/reference with the empty maskDir, readonly", () => {
  const plan = planStage(makeRequest({ isolation: RESPOND_ISOLATION }));
  const mask = findMount(plan, "/benchmark/reference");
  assert.equal(mask.host, MASK_DIR);
  assert.equal(mask.readonly, true);
});

test("respond profile can mask benchmark answer files and directories", () => {
  const plan = planStage(
    makeRequest({
      isolation: {
        ...RESPOND_ISOLATION,
        benchmarkMasks: [
          { path: "judge/expected-paths.json", kind: "file" },
          { path: "judge/reference", kind: "dir" },
        ],
      },
    }),
  );
  const expectedFile = findMount(plan, "/benchmark/judge/expected-paths.json");
  assert.equal(expectedFile.host, MASK_FILE);
  assert.equal(expectedFile.readonly, true);
  const expectedDir = findMount(plan, "/benchmark/judge/reference");
  assert.equal(expectedDir.host, MASK_DIR);
  assert.equal(expectedDir.readonly, true);
});

test("respond profile rejects benchmark masks outside /benchmark", () => {
  for (const path of [
    "../expected-paths.json",
    "/tmp/expected-paths.json",
    "judge/../../workspace/expected-paths.json",
    "C:/expected-paths.json",
    "judge\\expected-paths.json",
  ]) {
    assert.throws(
      () => planStage(
        makeRequest({
          isolation: {
            ...RESPOND_ISOLATION,
            benchmarkMasks: [{ path, kind: "file" }],
          },
        }),
      ),
      /path must be relative and inside the benchmark|path must not contain '\.\.' segments/,
    );
  }
});

test("respond profile can overlay local fixtures with the generated inputs-only file", () => {
  const plan = planStage(
    makeRequest({
      isolation: {
        ...RESPOND_ISOLATION,
        benchmarkOverrides: [{ path: "judge/fixtures.json", host: "/host/tmp/repeat-0/inputs.json" }],
      },
    }),
  );
  const fixtures = findMount(plan, "/benchmark/judge/fixtures.json");
  assert.equal(fixtures.host, "/host/tmp/repeat-0/inputs.json");
  assert.equal(fixtures.readonly, true);
});

test("respond profile rejects benchmark overrides outside /benchmark", () => {
  for (const path of [
    "../fixtures.json",
    "/tmp/fixtures.json",
    "judge/../../workspace/fixtures.json",
  ]) {
    assert.throws(
      () => planStage(
        makeRequest({
          isolation: {
            ...RESPOND_ISOLATION,
            benchmarkOverrides: [{ path, host: "/host/tmp/repeat-0/inputs.json" }],
          },
        }),
      ),
      /path must be relative and inside the benchmark|path must not contain '\.\.' segments/,
    );
  }
});

test("respond profile adds --network=none", () => {
  const plan = planStage(makeRequest({ isolation: RESPOND_ISOLATION }));
  assert.ok(plan.runArgs.includes("--network=none"));
});

test("respond profile mounts /benchmark readonly and the workspace RW at /workspace", () => {
  const plan = planStage(makeRequest({ isolation: RESPOND_ISOLATION }));
  const benchmark = findMount(plan, "/benchmark");
  assert.equal(benchmark.host, BENCHMARK_DIR);
  assert.equal(benchmark.readonly, true);
  const workspace = findMount(plan, "/workspace");
  assert.equal(workspace.host, WORKSPACE_DIR);
  assert.equal(workspace.readonly, false);
  assert.equal(plan.env.METABENCH_WORKSPACE, "/workspace");
});

test("respond profile points METABENCH_OUT at /out/<basename of outPath>", () => {
  const plan = planStage(makeRequest({ isolation: RESPOND_ISOLATION }));
  assert.equal(plan.env.METABENCH_OUT, "/out/test-result.json");
  const out = findMount(plan, "/out");
  assert.equal(out.host, "/host/tmp/repeat-0");
  assert.equal(out.readonly, false);
});

test("respond profile mounts inputsFile readonly under /inputs and exposes METABENCH_INPUTS", () => {
  const plan = planStage(
    makeRequest({ isolation: RESPOND_ISOLATION, inputsFile: "/host/tmp/repeat-0/inputs.json" }),
  );
  const inputs = findMount(plan, "/inputs/inputs.json");
  assert.equal(inputs.host, "/host/tmp/repeat-0/inputs.json");
  assert.equal(inputs.readonly, true);
  assert.equal(plan.env.METABENCH_INPUTS, "/inputs/inputs.json");
});

test("respond profile leaks no host workspace path into the container env", () => {
  const plan = planStage(
    makeRequest({ isolation: RESPOND_ISOLATION, inputsFile: "/host/tmp/repeat-0/inputs.json" }),
  );
  for (const [key, value] of Object.entries(plan.env)) {
    assert.ok(
      !value.includes(WORKSPACE_DIR),
      `env ${key}=${value} contains the host workspace path`,
    );
  }
});

// ---------------------------------------------------------------------------
// (2) judge profile — trusted step, fixtures present, agent workspace absent.
// ---------------------------------------------------------------------------

test("judge profile mounts no workspace and sets no METABENCH_WORKSPACE", () => {
  const plan = planStage(makeRequest({ isolation: JUDGE_ISOLATION }));
  assert.equal(
    plan.mounts.find((m) => m.container === "/workspace"),
    undefined,
  );
  assert.ok(!("METABENCH_WORKSPACE" in plan.env));
});

test("judge profile mounts the suite _shared readonly and runs network-none", () => {
  const plan = planStage(makeRequest({ isolation: JUDGE_ISOLATION }));
  const shared = findMount(plan, "/_shared");
  assert.equal(shared.host, "/host/benchmarks/suite/_shared");
  assert.equal(shared.readonly, true);
  assert.ok(plan.runArgs.includes("--network=none"));
});

test("judge profile rewrites METABENCH_RESPONSES and METABENCH_TRUTH to /out/<basename>", () => {
  const plan = planStage(
    makeRequest({
      isolation: JUDGE_ISOLATION,
      extraEnv: {
        METABENCH_RESPONSES: "/host/tmp/repeat-0/responses.json",
        METABENCH_TRUTH: "/host/tmp/repeat-0/truth.json",
      },
    }),
  );
  assert.equal(plan.env.METABENCH_RESPONSES, "/out/responses.json");
  assert.equal(plan.env.METABENCH_TRUTH, "/out/truth.json");
});

// ---------------------------------------------------------------------------
// (3) default/legacy profile — permissive: everything mounted, network on.
// ---------------------------------------------------------------------------

test("default profile mounts workspace, /_shared, and /benchmark with no mask and no --network=none", () => {
  const plan = planStage(makeRequest({ isolation: {} }));
  assert.equal(findMount(plan, "/workspace").host, WORKSPACE_DIR);
  assert.equal(findMount(plan, "/_shared").host, "/host/benchmarks/suite/_shared");
  assert.equal(findMount(plan, "/benchmark").host, BENCHMARK_DIR);
  assert.equal(
    plan.mounts.find((m) => m.container === "/benchmark/reference"),
    undefined,
  );
  assert.ok(!plan.runArgs.includes("--network=none"));
});

// ---------------------------------------------------------------------------
// (4) run args ordering and extra mounts resolution.
// ---------------------------------------------------------------------------

test("--network=none is appended after manifest run_args so it wins", () => {
  const plan = planStage(
    makeRequest({
      isolation: { networkNone: true },
      extraRunArgs: ["--cpus=2", "--network=bridge"],
    }),
  );
  assert.deepEqual(plan.runArgs, ["--cpus=2", "--network=bridge", "--network=none"]);
});

test("relative extraMounts hosts are resolved against the benchmark dir; absolute kept", () => {
  const plan = planStage(
    makeRequest({
      extraMounts: [
        { host: "ref-data", container: "/opt/ref", readonly: true },
        { host: "/abs/elsewhere", container: "/opt/abs", readonly: false },
      ],
    }),
  );
  const rel = findMount(plan, "/opt/ref");
  assert.equal(rel.host, resolve(BENCHMARK_DIR, "ref-data"));
  assert.equal(rel.readonly, true);
  const abs = findMount(plan, "/opt/abs");
  assert.equal(abs.host, "/abs/elsewhere");
  assert.equal(abs.readonly, false);
});

// ---------------------------------------------------------------------------
// (6) assertStageExit — the shell contract.
// ---------------------------------------------------------------------------

test("assertStageExit returns on a clean exit", () => {
  assertStageExit("respond", execResult({ exitCode: 0, timedOut: false }));
});

test("assertStageExit throws a StageError naming the label on a non-zero exit", () => {
  assert.throws(
    () => assertStageExit("judge", execResult({ exitCode: 2 })),
    (err: unknown) => {
      assert.ok(err instanceof StageError);
      assert.equal(err.label, "judge");
      assert.ok(err.message.includes("judge"));
      assert.ok(err.message.includes("exit code 2"));
      assert.equal(err.exec.exitCode, 2);
      return true;
    },
  );
});

test("assertStageExit throws on timeout even when exitCode is 0", () => {
  assert.throws(
    () => assertStageExit("respond", execResult({ exitCode: 0, timedOut: true })),
    (err: unknown) => {
      assert.ok(err instanceof StageError);
      assert.equal(err.label, "respond");
      assert.ok(err.message.includes("timed out"));
      return true;
    },
  );
});

test("assertStageExit treats a null exitCode (killed by signal) as failure", () => {
  assert.throws(
    () => assertStageExit("oracle", execResult({ exitCode: null, signal: "SIGKILL" })),
    (err: unknown) => {
      assert.ok(err instanceof StageError);
      assert.ok(err.message.includes("signal SIGKILL"));
      return true;
    },
  );
});

// ---------------------------------------------------------------------------
// (7) parseOutput — JSON contract enforcement.
// ---------------------------------------------------------------------------

test("parseOutput rejects when the stage did not write the out file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "metabench-stage-"));
  await assert.rejects(
    parseOutput(join(dir, "missing.json"), execResult(), TestResultSchema, "test"),
    /did not write/,
  );
});

test("parseOutput rejects invalid JSON", async () => {
  const dir = await mkdtemp(join(tmpdir(), "metabench-stage-"));
  const outPath = join(dir, "bad.json");
  await writeFile(outPath, "this is not json {", "utf8");
  await assert.rejects(
    parseOutput(outPath, execResult(), TestResultSchema, "test"),
    /invalid JSON/,
  );
});

test("parseOutput rejects JSON that does not match the schema", async () => {
  const dir = await mkdtemp(join(tmpdir(), "metabench-stage-"));
  const outPath = join(dir, "mismatch.json");
  await writeFile(outPath, JSON.stringify({ passed: "three", failed: 0, total: 3 }), "utf8");
  await assert.rejects(
    parseOutput(outPath, execResult(), TestResultSchema, "test"),
    /did not match schema/,
  );
});

test("parseOutput resolves valid JSON and applies zod defaults", async () => {
  const dir = await mkdtemp(join(tmpdir(), "metabench-stage-"));
  const outPath = join(dir, "good.json");
  await writeFile(outPath, JSON.stringify({ passed: 3, failed: 0, total: 3 }), "utf8");
  const result = await parseOutput(outPath, execResult(), TestResultSchema, "test");
  assert.equal(result.passed, 3);
  assert.equal(result.failed, 0);
  assert.equal(result.total, 3);
  assert.deepEqual(result.failures, []);
  assert.equal(result.duration_seconds, 0);
});

// ---------------------------------------------------------------------------
// (8) stageTimeoutMs — defaults and manifest overrides.
// ---------------------------------------------------------------------------

test("stageTimeoutMs falls back to STAGE_TIMEOUTS_MS when the instruction has no override", () => {
  const instruction = {} as unknown as Instruction;
  assert.equal(stageTimeoutMs(instruction, "respond"), STAGE_TIMEOUTS_MS.respond);
  assert.equal(stageTimeoutMs(instruction, "judge"), STAGE_TIMEOUTS_MS.judge);
});

test("stageTimeoutMs converts a per-instruction timeouts_seconds override to milliseconds", () => {
  const instruction = { timeouts_seconds: { judge: 5 } } as unknown as Instruction;
  assert.equal(stageTimeoutMs(instruction, "judge"), 5000);
  // Other stages keep the framework default.
  assert.equal(stageTimeoutMs(instruction, "respond"), STAGE_TIMEOUTS_MS.respond);
});

// ---------------------------------------------------------------------------
// (9) expandCommand — template substitution.
// ---------------------------------------------------------------------------

test("expandCommand substitutes {{workspace}}", () => {
  assert.equal(
    expandCommand("bash {{workspace}}/run.sh --in {{workspace}}/data", { workspace: "/workspace" }),
    "bash /workspace/run.sh --in /workspace/data",
  );
});

test("expandCommand throws on an unknown {{var}}", () => {
  assert.throws(
    () => expandCommand("bash {{nope}}/run.sh", { workspace: "/workspace" }),
    /Unknown command variable: \{\{nope\}\}/,
  );
});

test("planStage expands the command template against /workspace", () => {
  const plan = planStage(makeRequest({ commandTemplate: "bash {{workspace}}/run.sh" }));
  assert.equal(plan.command, "bash /workspace/run.sh");
  assert.equal(plan.workdir, "/benchmark");
});
