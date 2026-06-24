import { test } from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const benchmarksDir = join(repoRoot, "benchmarks");
const bannedPromptMarkers = [
  "Completion contract (required)",
  "metabench/completion/v1",
];

interface PromptText {
  path: string;
  text: string;
}

async function promptFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = await Promise.all(
    entries.map(async (entry) => {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) return promptFiles(path);
      return entry.name === "prompt.md" ? [path] : [];
    }),
  );
  return files.flat();
}

async function promptSnapshotFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = await Promise.all(
    entries.map(async (entry) => {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) return promptSnapshotFiles(path);
      return entry.name === "issue-snapshot.json" ? [path] : [];
    }),
  );
  return files.flat();
}

async function benchmarkPromptTexts(): Promise<PromptText[]> {
  const promptPaths = await promptFiles(benchmarksDir);
  const snapshots = await promptSnapshotFiles(benchmarksDir);
  const prompts: PromptText[] = [];
  for (const path of promptPaths) {
    prompts.push({ path, text: await readFile(path, "utf8") });
  }
  for (const path of snapshots) {
    const parsed = JSON.parse(await readFile(path, "utf8")) as { rendered_prompt?: unknown };
    if (typeof parsed.rendered_prompt === "string") {
      prompts.push({ path, text: parsed.rendered_prompt });
    }
  }
  return prompts;
}

test("benchmark prompts do not contain runtime completion-contract boilerplate", async () => {
  const prompts = await benchmarkPromptTexts();
  assert.ok(prompts.length > 0, "expected at least one benchmark prompt");

  const violations: string[] = [];
  for (const prompt of prompts) {
    for (const marker of bannedPromptMarkers) {
      if (prompt.text.includes(marker)) {
        violations.push(`${relative(repoRoot, prompt.path)} contains ${JSON.stringify(marker)}`);
      }
    }
  }

  assert.deepEqual(violations, []);
});
