#!/usr/bin/env node
// Feed every fixture input line to `solve` and collect its stdout lines,
// mapping output[i] to case[i] (core first, then edge). The judge compares.
const { readFileSync, writeFileSync } = require("node:fs");
const { spawnSync } = require("node:child_process");

const TIMEOUT_MS = 300_000;

function main() {
  const inputsPath = process.env.METABENCH_INPUTS;
  const outPath = process.env.METABENCH_OUT;
  const solve = process.argv[2];
  if (!inputsPath || !outPath || !solve) {
    console.error("usage: respond.cjs <solve_executable>");
    process.exit(2);
  }

  const data = JSON.parse(readFileSync(inputsPath, "utf8"));
  const cases = [...(data.cases?.core ?? []), ...(data.cases?.edge ?? [])];
  const stdin = cases.map((c) => `${String(c.input).trim()}\n`).join("");

  const child = spawnSync(solve, [], {
    input: stdin,
    encoding: "utf8",
    timeout: TIMEOUT_MS,
    maxBuffer: 64 * 1024 * 1024,
  });

  if (child.error) {
    console.error(`[respond] ${child.error.code === "ETIMEDOUT" ? "solve timed out" : `solve failed: ${child.error.message}`}`);
  } else if (child.status !== 0) {
    console.error(`[respond] solve exited ${child.status}`);
  }

  const outlines = String(child.stdout ?? "").split(/\r?\n/);
  const outputs = cases.map((_, i) => (outlines[i] ?? "").trim());
  writeFileSync(outPath, `${JSON.stringify({ outputs }, null, 2)}\n`, "utf8");
  console.error(`[respond] wrote ${outputs.length} outputs (solve exit ${child.status})`);
}

main();
