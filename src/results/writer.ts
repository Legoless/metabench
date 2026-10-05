import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
  HarnessPluginProvenanceSchema,
  HarnessExecutionSettingsSchema,
  RunCostSchema,
  TestResultSchema,
  type RunArtifact,
  type RunResult,
  type TestResultJson,
} from "./schema.js";

export async function writeRunArtifact(path: string, run: RunArtifact): Promise<void> {
  assertRunArtifact(run);
  await writeJsonAtomic(path, run);
}

export async function writeJudgeArtifact(path: string, judge: TestResultJson): Promise<void> {
  await writeJsonAtomic(path, TestResultSchema.parse(judge));
}

export async function readRunArtifact(path: string): Promise<RunArtifact | undefined> {
  const parsed = await readJson(path);
  if (!isRecord(parsed) || parsed.schema !== "metabench/run/v1") return undefined;
  if (
    typeof parsed.run_id !== "string" ||
    parsed.run_id.length === 0 ||
    !Number.isInteger(parsed.repeat_index) ||
    (parsed.repeat_index as number) < 0
  ) return undefined;
  if (!isRecord(parsed.benchmark) || typeof parsed.benchmark.suite !== "string") return undefined;
  if (!isRecord(parsed.harness) || typeof parsed.harness.name !== "string") return undefined;
  if (parsed.harness.settings !== undefined && !HarnessExecutionSettingsSchema.safeParse(parsed.harness.settings).success) return undefined;
  if (
    parsed.harness.plugins !== undefined &&
    !HarnessPluginProvenanceSchema.safeParse(parsed.harness.plugins).success
  ) return undefined;
  if (
    !Array.isArray(parsed.missing_required_files) ||
    !parsed.missing_required_files.every((file) => typeof file === "string")
  ) return undefined;
  const cost = RunCostSchema.safeParse(parsed.run_cost);
  if (!cost.success) return undefined;
  return { ...parsed, run_cost: cost.data } as RunArtifact;
}

export async function readJudgeArtifact(path: string): Promise<TestResultJson | undefined> {
  const parsed = await readJson(path);
  const judge = TestResultSchema.safeParse(parsed);
  return judge.success ? judge.data : undefined;
}

export function runArtifactAsResult(run: RunArtifact): RunResult {
  return joinRunAndJudge(run, {
    completion: 0,
    duration: 0,
    skipped_reason: "consumption snapshot before judge",
  });
}

export function joinRunAndJudge(run: RunArtifact, judge: TestResultJson): RunResult {
  const { schema: _schema, missing_required_files, ...rest } = run;
  return {
    ...rest,
    schema: "metabench/result/v1",
    correctness: {
      completion: judge.completion,
      ...(typeof judge.score === "number" ? { score: judge.score } : {}),
      duration: judge.duration,
      ...(judge.skipped_reason ? { skipped_reason: judge.skipped_reason } : {}),
      ...(judge.details ? { details: judge.details } : {}),
      missing_required_files,
    },
  };
}

async function readJson(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    return undefined;
  }
}

export async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(value, null, 2) + "\n", {
      encoding: "utf8",
      mode: 0o600,
    });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined);
  }
}

function assertRunArtifact(run: RunArtifact): void {
  if (run.schema !== "metabench/run/v1") throw new Error("invalid run artifact schema");
  if (!run.run_id || !Number.isInteger(run.repeat_index) || run.repeat_index < 0) {
    throw new Error("invalid run artifact identity");
  }
  RunCostSchema.parse(run.run_cost);
  if (run.harness.plugins !== undefined && !HarnessPluginProvenanceSchema.safeParse(run.harness.plugins).success) {
    throw new Error("invalid harness plugin provenance");
  }
  if (run.harness.settings !== undefined && !HarnessExecutionSettingsSchema.safeParse(run.harness.settings).success) {
    throw new Error("invalid harness execution settings");
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
