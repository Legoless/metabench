import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
  RunCostSchema,
  TestResultSchema,
  type RunArtifact,
  type RunResult,
  type TestResultJson,
} from "./schema.js";

export async function writeRunArtifact(path: string, run: RunArtifact): Promise<void> {
  await writeJson(path, run);
}

export async function writeJudgeArtifact(path: string, judge: TestResultJson): Promise<void> {
  await writeJson(path, judge);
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

export function joinRunAndJudge(run: RunArtifact, judge: TestResultJson): RunResult {
  const { schema: _schema, missing_required_files, ...rest } = run;
  return {
    ...rest,
    schema: "metabench/result/v1",
    correctness: {
      completion: judge.completion,
      ...(typeof judge.score === "number" ? { score: judge.score } : {}),
      ...(judge.score_label ? { score_label: judge.score_label } : {}),
      duration: judge.duration,
      ...(judge.skipped_reason ? { skipped_reason: judge.skipped_reason } : {}),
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

async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(value, null, 2) + "\n", "utf8");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
