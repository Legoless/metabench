#!/usr/bin/env node
// Completion is the fraction of all exact-output cases passed.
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

  const total = core.length + edge.length;
  const completion = total > 0 ? (coreCorrect + edgeCorrect) / total : 0;
  const duration = Number(process.hrtime.bigint() - start) / 1e9;

  writeFileSync(outPath, `${JSON.stringify({ completion, duration }, null, 2)}\n`, "utf8");
  console.error(`[judge] core=${coreCorrect}/${core.length} edge=${edgeCorrect}/${edge.length} completion=${completion}`);
}

main();
