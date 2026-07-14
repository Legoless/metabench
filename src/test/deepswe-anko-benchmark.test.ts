import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const benchmarkDir = join(repoRoot, "benchmarks", "deepswe", "anko-default-function-arguments");

test("deepswe/anko grades behavior through the interpreter, not source tokens", async () => {
  const manifest = JSON.parse(await readFile(join(benchmarkDir, "benchmark.json"), "utf8")) as {
    judge: { command: string };
  };
  // A single behavioral entry point; the old respond.go/judge.go token-matching
  // pipeline (which scored comment-only files 100%) is gone.
  assert.equal(manifest.judge.command, "judge/run.sh");

  // run.sh builds the checker inside the agent's overlaid Anko module so its
  // github.com/mattn/anko/* imports resolve to the agent's local packages, then
  // runs it offline.
  const runSh = await readFile(join(benchmarkDir, "judge", "run.sh"), "utf8");
  assert.match(runSh, /metabench_check/);
  assert.match(runSh, /go run \.\/metabench_check/);

  const checker = await readFile(join(benchmarkDir, "judge", "anko_check.go"), "utf8");
  // Behavioral, not token-matching: parse + run scripts through the real VM.
  assert.match(checker, /parser\.ParseSrc/);
  assert.match(checker, /vm\.Run/);
  assert.match(checker, /default-uses-current-outer-var/);
  assert.match(checker, /default-evaluated-each-call/);
  // Exercises the contract's invalid-declaration error message.
  assert.match(checker, /invalid default argument declaration/);
  // Emits completion only — no redundant score (score == completion * 100).
  assert.match(checker, /"completion"/);
  assert.doesNotMatch(checker, /"score"/);
});
