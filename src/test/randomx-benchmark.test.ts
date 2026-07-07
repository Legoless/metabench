import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const benchmarkDir = join(repoRoot, "benchmarks", "mining", "randomx");
const judgePath = join(benchmarkDir, "judge", "judge.swift");
const fixturesPath = join(benchmarkDir, "judge", "fixtures.json");

function run(command: string, args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): Promise<void> {
  return new Promise((resolveRun, rejectRun) => {
    execFile(
      command,
      args,
      { cwd: options.cwd ?? repoRoot, env: options.env, timeout: 60_000, maxBuffer: 8 * 1024 * 1024 },
      (err, _stdout, stderr) => {
        if (err) {
          rejectRun(new Error(`${command} ${args.join(" ")} failed: ${err.message}\n${stderr}`));
          return;
        }
        resolveRun();
      },
    );
  });
}

async function canRunSwift(): Promise<boolean> {
  try {
    await run("swift", ["--version"]);
    return true;
  } catch {
    return false;
  }
}

test("mining/randomx judge is Swift, not Python", async () => {
  const manifest = JSON.parse(await readFile(join(benchmarkDir, "benchmark.json"), "utf8")) as {
    instructions: Array<{ judge: { command: string } }>;
  };
  const command = manifest.instructions[0]!.judge.command;
  const runScript = await readFile(join(benchmarkDir, "judge", "run.sh"), "utf8");
  const dockerfile = await readFile(join(benchmarkDir, "Dockerfile"), "utf8");

  assert.match(command, /\bswift\s+judge\/judge\.swift\b/);
  assert.doesNotMatch(command, /\bpython3?\b|judge\.py/);
  assert.match(runScript, /\bswift\s+"\$\{SCRIPT_DIR\}\/judge\.swift"/);
  assert.doesNotMatch(runScript, /\bpython3?\b|judge\.py/);
  assert.doesNotMatch(dockerfile, /\bpython3?\b/);
  assert.match(await readFile(judgePath, "utf8"), /struct Payload: Encodable/);
});

test("mining/randomx Swift judge scores fixture responses", async (t) => {
  if (!(await canRunSwift())) {
    t.skip("swift is not available");
    return;
  }

  const root = await mkdtemp(join(tmpdir(), "metabench-randomx-judge-"));
  try {
    const outPath = join(root, "out.json");
    const responsesPath = join(root, "responses.json");
    await writeFile(
      responsesPath,
      JSON.stringify({
        groups: [
          {
            vectors: [
              {
                output_hex: "639183aae1bf4c9a35884cb46b09cad9175f04efd7684e7262a0ac1c2f0b4e3f",
              },
              {
                output_hex: "bad",
              },
            ],
          },
        ],
      }),
      "utf8",
    );

    await run("swift", [judgePath, fixturesPath, responsesPath], {
      env: { ...process.env, METABENCH_OUT: outPath },
    });
    const result = JSON.parse(await readFile(outPath, "utf8")) as {
      passed: number;
      failed: number;
      total: number;
      completion: number;
      score: number;
      score_label: string;
      failures: unknown[];
    };

    assert.equal(result.passed, 1);
    assert.equal(result.failed, 9);
    assert.equal(result.total, 10);
    assert.equal(result.completion, 10);
    assert.equal(result.score, 10);
    assert.equal(result.score_label, "correctness");
    assert.equal(result.failures.length, 9);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
