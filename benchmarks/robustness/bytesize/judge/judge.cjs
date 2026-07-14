#!/usr/bin/env node
// Robustness grading with a distinct completion vs quality signal:
//   completion = fraction of CORE happy-path cases passed (0.0-1.0)
//   score      = percent of the hidden EDGE-case battery passed (1 decimal)
// Responses are ordered core-first then edge (see respond.cjs).
const { readFileSync, writeFileSync } = require("node:fs");

function load(p) {
  return JSON.parse(readFileSync(p, "utf8"));
}

function countCorrect(cases, outputs, offset) {
  let correct = 0;
  for (let i = 0; i < cases.length; i++) {
    const expected = String(cases[i].expected).trim();
    const actual = String(outputs[offset + i] ?? "").trim();
    if (actual === expected) correct += 1;
  }
  return correct;
}

function main() {
  if (process.argv.length !== 4) {
    console.error("usage: judge.cjs <fixtures.json> <responses.json>");
    process.exit(2);
  }
  const outPath = process.env.METABENCH_OUT;
  if (!outPath) {
    console.error("METABENCH_OUT env var required");
    process.exit(2);
  }

  const start = process.hrtime.bigint();
  const fixtures = load(process.argv[2]);
  const responses = load(process.argv[3]);
  const core = fixtures.cases?.core ?? [];
  const edge = fixtures.cases?.edge ?? [];
  const outputs = responses.outputs ?? [];

  const coreCorrect = countCorrect(core, outputs, 0);
  const edgeCorrect = countCorrect(edge, outputs, core.length);

  const completion = core.length > 0 ? coreCorrect / core.length : 0;
  const score = edge.length > 0 ? Math.round((edgeCorrect / edge.length) * 1000) / 10 : 0;
  const duration = Number(process.hrtime.bigint() - start) / 1e9;

  writeFileSync(outPath, `${JSON.stringify({ completion, score, duration }, null, 2)}\n`, "utf8");
  console.error(`[judge] core=${coreCorrect}/${core.length} edge=${edgeCorrect}/${edge.length} completion=${completion} score=${score}`);
}

main();
