import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { RunArtifactSchema, type RunResult } from "./schema.js";

export async function writeResult(path: string, result: RunResult): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(result, null, 2) + "\n", "utf8");
}

// The per-repeat run.json artifact: the harness-run cost record.
export async function writeRunArtifact(path: string, cost: RunResult["run_cost"]): Promise<void> {
  await writeFile(path, JSON.stringify(cost, null, 2) + "\n", "utf8");
}

// Read + validate a run.json (or legacy usage.json). Returns undefined on a
// missing or corrupt file — callers fall back to the run_cost embedded in the
// judge.json result.
export async function readRunArtifact(path: string): Promise<RunResult["run_cost"] | undefined> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch {
    return undefined;
  }
  try {
    const parsed = RunArtifactSchema.safeParse(JSON.parse(raw));
    return parsed.success ? (parsed.data as RunResult["run_cost"]) : undefined;
  } catch {
    return undefined;
  }
}
