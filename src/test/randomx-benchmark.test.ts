import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { findInstruction, loadManifest } from "../benchmarks/manifest.js";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const benchmarkDir = join(repoRoot, "benchmarks", "mining", "randomx");
const judgePath = join(benchmarkDir, "judge", "judge.swift");
const fixturesPath = join(benchmarkDir, "judge", "fixtures.json");
const harnessPath = join(benchmarkDir, "workspace", "Sources", "MetabenchHarness", "main.swift");

function run(command: string, args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): Promise<void> {
  return new Promise((resolveRun, rejectRun) => {
    execFile(
      command,
      args,
      { cwd: options.cwd ?? repoRoot, env: options.env, timeout: 300_000, maxBuffer: 8 * 1024 * 1024 },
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
  const loaded = await loadManifest(join(benchmarkDir, "benchmark.json"));
  const command = findInstruction(loaded.manifest).judge.command;
  const runScript = await readFile(join(benchmarkDir, "judge", "run.sh"), "utf8");
  const dockerfile = await readFile(join(benchmarkDir, "Dockerfile"), "utf8");

  assert.match(command, /\bjudge\/run\.sh\b/);
  assert.doesNotMatch(command, /\bpython3?\b|judge\.py/);
  assert.match(runScript, /\bswift\s+"\$\{SCRIPT_DIR\}\/judge\.swift"/);
  assert.doesNotMatch(runScript, /\bpython3?\b|judge\.py/);
  assert.doesNotMatch(dockerfile, /\bpython3?\b/);
  assert.match(await readFile(judgePath, "utf8"), /struct Payload: Encodable/);
  const harness = await readFile(harnessPath, "utf8");
  assert.match(harness, /withTaskGroup/);
  assert.match(harness, /vectorIndex != 0 \|\| RandomX\.hash/);
});

test("mining/randomx Swift judge scores fixture responses", async () => {
  assert.ok(await canRunSwift(), "swift toolchain required for this test: install it from https://swift.org/install");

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
      completion: number;
      score?: number;
    };

    // 1 of 10 vectors pass → completion 0.1 (0.0–1.0 fraction). The judge emits
    // no `score`; completion is the sole correctness signal.
    assert.ok(Math.abs(result.completion - 0.1) < 1e-9, `completion was ${result.completion}`);
    assert.equal(result.score, undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
