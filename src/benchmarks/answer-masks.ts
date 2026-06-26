import { readdir } from "node:fs/promises";
import { join, posix } from "node:path";
import { normalizeBenchmarkRelativePath } from "./manifest.js";

export function isAnswerMaskCandidate(name: string): boolean {
  return /expected/i.test(name) || name === "76897-1.mpd";
}

export function isAnswerMaskDeclared(candidate: string, declaredMasks: Set<string>): boolean {
  for (const declared of declaredMasks) {
    if (candidate === declared || candidate.startsWith(`${declared}/`)) {
      return true;
    }
  }
  return false;
}

export async function findUndeclaredAnswerMaskCandidates(benchmarkDir: string): Promise<string[]> {
  const judgeDir = join(benchmarkDir, "judge");
  const found = new Set<string>();
  try {
    await collectAnswerMaskCandidates(judgeDir, "judge", found);
  } catch {
    return [];
  }
  return [...found].sort();
}

async function collectAnswerMaskCandidates(
  hostDir: string,
  relativeDir: string,
  found: Set<string>,
): Promise<void> {
  const entries = await readdir(hostDir, { withFileTypes: true });
  for (const entry of entries) {
    const rel = normalizeBenchmarkRelativePath(posix.join(relativeDir, entry.name));
    if ((entry.isFile() || entry.isDirectory()) && isAnswerMaskCandidate(entry.name)) {
      found.add(rel);
    }
    if (entry.isDirectory()) {
      await collectAnswerMaskCandidates(join(hostDir, entry.name), rel, found);
    }
  }
}
