import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { DockerMount, Instruction } from "../benchmarks/manifest.js";
import type { ExecResult } from "../util/exec.js";
import {
  verifyJudgeDeterminism,
  agentTimeoutMs,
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
const OUT_PATH = "/host/tmp/judge-output-abc/judge.json";

function makeRequest(overrides: Partial<StagePlanRequest> = {}): StagePlanRequest {
  return {
    benchmarkDir: BENCHMARK_DIR,
    hostWorkspaceDir: WORKSPACE_DIR,
    commandTemplate: "bash {{workspace}}/run.sh",
    outPath: OUT_PATH,
    isolation: {},
    extraMounts: [],
    extraRunArgs: [],
    ...overrides,
  };
}

// The grading profile: workspace copied into the image, no _shared, offline.
// There is no masking — the agent never runs here.
const RESPOND_ISOLATION: StageIsolation = {
  mountWorkspace: false,
  workspaceInImage: true,
  mountShared: false,
  networkNone: true,
};

const JUDGE_ISOLATION: StageIsolation = {
  mountWorkspace: false,
  workspaceInImage: true,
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

test("respond profile adds --network=none", () => {
  const plan = planStage(makeRequest({ isolation: RESPOND_ISOLATION }));
  assert.ok(plan.runArgs.includes("--network=none"));
});

test("respond profile mounts /benchmark readonly and uses image workspace", () => {
  const plan = planStage(makeRequest({ isolation: RESPOND_ISOLATION }));
  const benchmark = findMount(plan, "/benchmark");
  assert.equal(benchmark.host, BENCHMARK_DIR);
  assert.equal(benchmark.readonly, true);
  assert.equal(plan.mounts.find((m) => m.container === "/workspace"), undefined);
  assert.equal(plan.env.METABENCH_WORKSPACE, "/workspace");
});

test("respond profile points METABENCH_OUT at the isolated judge.json output", () => {
  const plan = planStage(makeRequest({ isolation: RESPOND_ISOLATION }));
  assert.equal(plan.env.METABENCH_OUT, "/out/judge.json");
  const out = findMount(plan, "/out");
  assert.equal(out.host, "/host/tmp/judge-output-abc");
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

test("judge profile mounts no workspace but exposes image workspace env", () => {
  const plan = planStage(makeRequest({ isolation: JUDGE_ISOLATION }));
  assert.equal(
    plan.mounts.find((m) => m.container === "/workspace"),
    undefined,
  );
  assert.equal(plan.env.METABENCH_WORKSPACE, "/workspace");
});

test("judge profile mounts the suite _shared readonly and runs network-none", () => {
  const plan = planStage(makeRequest({ isolation: JUDGE_ISOLATION }));
  const shared = findMount(plan, "/_shared");
  assert.equal(shared.host, "/host/benchmarks/suite/_shared");
  assert.equal(shared.readonly, true);
  assert.ok(plan.runArgs.includes("--network=none"));
});

// ---------------------------------------------------------------------------
// (3) default profile — no workspace mount unless requested, network on.
// ---------------------------------------------------------------------------

test("default profile mounts /_shared and /benchmark with no workspace and no --network=none", () => {
  const plan = planStage(makeRequest({ isolation: {} }));
  assert.equal(plan.mounts.find((m) => m.container === "/workspace"), undefined);
  assert.ok(!("METABENCH_WORKSPACE" in plan.env));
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
  assertStageExit("judge", execResult({ exitCode: 0, timedOut: false }));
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
    () => assertStageExit("judge", execResult({ exitCode: 0, timedOut: true })),
    (err: unknown) => {
      assert.ok(err instanceof StageError);
      assert.equal(err.label, "judge");
      assert.ok(err.message.includes("timed out"));
      return true;
    },
  );
});

test("assertStageExit treats a null exitCode (killed by signal) as failure", () => {
  assert.throws(
    () => assertStageExit("judge", execResult({ exitCode: null, signal: "SIGKILL" })),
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
  await writeFile(outPath, JSON.stringify({ completion: "high" }), "utf8");
  await assert.rejects(
    parseOutput(outPath, execResult(), TestResultSchema, "test"),
    /did not match schema/,
  );
});

test("parseOutput rejects removed judge fields", async () => {
  const dir = await mkdtemp(join(tmpdir(), "metabench-stage-"));
  const outPath = join(dir, "removed.json");
  await writeFile(outPath, JSON.stringify({ completion: 1, score_label: "geometry" }), "utf8");
  await assert.rejects(
    parseOutput(outPath, execResult(), TestResultSchema, "test"),
    /did not match schema/,
  );
});

test("judge details accept flat primitives and reject nested or null values", () => {
  const details = { parts: 3, label: "ok", valid: true };
  assert.deepEqual(TestResultSchema.parse({ completion: 1, details }).details, details);
  for (const bad of [{ nested: { a: 1 } }, { list: [1] }, { none: null }, "flat"]) {
    assert.equal(TestResultSchema.safeParse({ completion: 1, details: bad }).success, false, JSON.stringify(bad));
  }
  assert.equal(TestResultSchema.safeParse({ completion: 1, details: { n: Infinity } }).success, false);
});

test("parseOutput resolves valid JSON and applies zod defaults", async () => {
  const dir = await mkdtemp(join(tmpdir(), "metabench-stage-"));
  const outPath = join(dir, "good.json");
  await writeFile(outPath, JSON.stringify({ completion: 1 }), "utf8");
  const result = await parseOutput(outPath, execResult(), TestResultSchema, "test");
  assert.equal(result.completion, 1);
  assert.equal(result.duration, 0);
});

// ---------------------------------------------------------------------------
// (8) stageTimeoutMs — defaults and manifest overrides.
// ---------------------------------------------------------------------------

test("stageTimeoutMs falls back to STAGE_TIMEOUTS_MS when the instruction has no override", () => {
  const instruction = {} as unknown as Instruction;
  assert.equal(stageTimeoutMs(instruction, "agent"), STAGE_TIMEOUTS_MS.agent);
  assert.equal(stageTimeoutMs(instruction, "judge"), STAGE_TIMEOUTS_MS.judge);
});

test("stageTimeoutMs converts an agent.timeout override to milliseconds", () => {
  const instruction = { agent: { timeout: 15 } } as unknown as Instruction;
  assert.equal(stageTimeoutMs(instruction, "agent"), 15_000);
});

test("stageTimeoutMs converts a judge.timeout override to milliseconds", () => {
  const instruction = { judge: { timeout: 5 } } as unknown as Instruction;
  assert.equal(stageTimeoutMs(instruction, "judge"), 5000);
});

test("stageTimeoutMs rejects values above the Node timer ceiling", () => {
  const instruction = { agent: { timeout: 2_147_484 } } as unknown as Instruction;
  assert.throws(() => stageTimeoutMs(instruction, "agent"), /supported maximum/);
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

// ---------------------------------------------------------------------------
// (8) agentTimeoutMs — the agent-phase deadline.
// ---------------------------------------------------------------------------

test("agentTimeoutMs uses env, manifest, then the 30-minute default", () => {
  const defaultInstruction = {} as unknown as Instruction;
  const manifestInstruction = { agent: { timeout: 15 } } as unknown as Instruction;

  assert.equal(agentTimeoutMs(defaultInstruction, {}), 30 * 60_000);
  assert.equal(agentTimeoutMs(manifestInstruction, {}), 15_000);
  assert.equal(agentTimeoutMs(manifestInstruction, { METABENCH_AGENT_TIMEOUT_MS: "" }), 15_000);
  assert.equal(agentTimeoutMs(manifestInstruction, { METABENCH_AGENT_TIMEOUT_MS: "  " }), 15_000);
  assert.equal(
    agentTimeoutMs(manifestInstruction, { METABENCH_AGENT_TIMEOUT_MS: "300000" }),
    300_000,
  );
});

test("agentTimeoutMs rejects invalid nonempty env overrides", () => {
  const instruction = { agent: { timeout: 15 } } as unknown as Instruction;

  for (const value of ["nope", "Infinity", "0", "-1", "2147483648"]) {
    assert.throws(
      () => agentTimeoutMs(instruction, { METABENCH_AGENT_TIMEOUT_MS: value }),
      /METABENCH_AGENT_TIMEOUT_MS must be a finite number greater than 0 and at most 2147483647ms/,
      value,
    );
  }
});

// Opt-in because it doubles grading cost; a judge whose verdict wobbles would
// otherwise report its own noise as the agent's variance across repeats.
test("judge determinism verification is off unless explicitly enabled", () => {
  assert.equal(verifyJudgeDeterminism({}), false);
  assert.equal(verifyJudgeDeterminism({ METABENCH_VERIFY_JUDGE: "1" }), true);
  assert.equal(verifyJudgeDeterminism({ METABENCH_VERIFY_JUDGE: "0" }), false);
  assert.equal(verifyJudgeDeterminism({ METABENCH_VERIFY_JUDGE: "" }), false);
  assert.equal(verifyJudgeDeterminism({ METABENCH_VERIFY_JUDGE: "true" }), false);
});
