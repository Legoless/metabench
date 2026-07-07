#!/usr/bin/env node
const { readFileSync, writeFileSync } = require("node:fs");

function load(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function normalized(value) {
  return typeof value === "string" ? value.trim().toLowerCase() : "<missing>";
}

function expectedHex(value) {
  return typeof value === "string" && value.length > 0 ? normalized(value) : "<missing expected>";
}

function main() {
  if (process.argv.length !== 4) {
    console.error("usage: judge.js <fixtures.json> <responses.json>");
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
  const failures = [];
  let passed = 0;
  let total = 0;

  const responseGroups = responses.groups ?? [];
  for (const [groupIndex, fixtureGroup] of (fixtures.groups ?? []).entries()) {
    const responseVectors = responseGroups[groupIndex]?.vectors ?? [];
    for (const [vectorIndex, vector] of (fixtureGroup.vectors ?? []).entries()) {
      const expected = expectedHex(vector.expected_hex);
      const actual = vectorIndex < responseVectors.length ? normalized(responseVectors[vectorIndex].output_hex) : "<missing>";
      if (actual === expected) {
        passed += 1;
      } else {
        failures.push({
          name: `${fixtureGroup.name ?? groupIndex} / ${vector.name ?? vectorIndex}`,
          expected,
          actual,
        });
      }
      total += 1;
    }
  }

  const failed = total - passed;
  const completion = total === 0 ? 0 : (passed / total) * 100;
  const durationSeconds = Number(process.hrtime.bigint() - start) / 1e9;
  const payload = {
    passed,
    failed,
    total,
    completion,
    score: Math.round(completion),
    score_label: "correctness",
    failures,
    duration_seconds: durationSeconds,
  };
  writeFileSync(outPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  console.error(`[judge] passed=${passed}/${total} (${failed} failed)`);
}

main();
