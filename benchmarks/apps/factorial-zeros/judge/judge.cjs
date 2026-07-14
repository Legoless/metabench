#!/usr/bin/env node
// APPS-style grading over one problem's I/O tests:
//   completion = Strict Accuracy  (1.0 iff every case passes, else 0.0)
//   score      = Test Case Average (percent of cases passed, 1 decimal)
const { readFileSync, writeFileSync } = require("node:fs");

function load(p) {
  return JSON.parse(readFileSync(p, "utf8"));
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
  const cases = [...(fixtures.cases?.core ?? []), ...(fixtures.cases?.edge ?? [])];
  const outputs = responses.outputs ?? [];

  let correct = 0;
  for (let i = 0; i < cases.length; i++) {
    const expected = String(cases[i].expected).trim();
    const actual = String(outputs[i] ?? "").trim();
    if (actual === expected) correct += 1;
  }

  const total = cases.length;
  const completion = total > 0 && correct === total ? 1 : 0;
  const score = total > 0 ? Math.round((correct / total) * 1000) / 10 : 0;
  const duration = Number(process.hrtime.bigint() - start) / 1e9;

  writeFileSync(outPath, `${JSON.stringify({ completion, score, duration }, null, 2)}\n`, "utf8");
  console.error(`[judge] correct=${correct}/${total} completion=${completion} score=${score}`);
}

main();
