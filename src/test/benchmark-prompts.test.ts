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

test("benchmark prompt.md files do not contain runtime completion-contract boilerplate", async () => {
  const prompts = await promptFiles(benchmarksDir);
  assert.ok(prompts.length > 0, "expected at least one benchmark prompt");

  const violations: string[] = [];
  for (const prompt of prompts) {
    const text = await readFile(prompt, "utf8");
    for (const marker of bannedPromptMarkers) {
      if (text.includes(marker)) {
        violations.push(`${relative(repoRoot, prompt)} contains ${JSON.stringify(marker)}`);
      }
    }
  }

  assert.deepEqual(violations, []);
});
