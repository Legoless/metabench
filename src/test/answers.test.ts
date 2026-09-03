import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { findAnswerKeys, stripAnswerKeys, writeInputsOnlyFixtures } from "../runner/answers.js";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

test("stripAnswerKeys removes every expected* key and keeps the inputs", () => {
  const stripped = stripAnswerKeys({
    algorithm: "iterated-sha256",
    groups: [
      {
        key_hex: "6578",
        name: "ex key 0",
        vectors: [{ name: "abc", input_hex: "616263", expected_hex: "deadbeef" }],
      },
    ],
  }) as Record<string, never>;
  assert.deepEqual(stripped, {
    algorithm: "iterated-sha256",
    groups: [{ key_hex: "6578", name: "ex key 0", vectors: [{ name: "abc", input_hex: "616263" }] }],
  });
});

test("stripAnswerKeys covers the naming variants benchmarks actually use", () => {
  const stripped = stripAnswerKeys({
    a: { expected: 1, keep: 1 },
    b: { expected_hex: 1, keep: 2 },
    c: { expectedHash: 1, keep: 3 },
    d: { expectedOutputs: [1, 2], keep: 4 },
    e: { EXPECTED: 1, keep: 5 },
  });
  assert.deepEqual(stripped, {
    a: { keep: 1 },
    b: { keep: 2 },
    c: { keep: 3 },
    d: { keep: 4 },
    e: { keep: 5 },
  });
});

test("stripAnswerKeys leaves lookalike keys that are not answers alone", () => {
  // "unexpected" does not start with "expected"; neither does "ex".
  const stripped = stripAnswerKeys({ unexpected_input: 1, ex: 2, expectation: 3 });
  // `expectation` DOES start with "expected"? No — guard the real behaviour.
  assert.deepEqual(stripped, { unexpected_input: 1, ex: 2, expectation: 3 });
});

test("findAnswerKeys reports the path of anything still carrying an answer", () => {
  assert.deepEqual(findAnswerKeys({ cases: [{ expected: 1 }] }), ["$.cases[0].expected"]);
  assert.deepEqual(findAnswerKeys({ cases: [{ input: 1 }] }), []);
});

test("writeInputsOnlyFixtures produces an answers-free file next to the original", async () => {
  const dir = await mkdtemp(join(tmpdir(), "metabench-answers-"));
  try {
    const source = join(dir, "fixtures.json");
    await writeFile(
      source,
      JSON.stringify({ cases: { core: [{ input: "5", expected: "1" }] } }),
      "utf8",
    );
    const destDir = join(dir, "masked");
    const masked = await writeInputsOnlyFixtures(source, destDir);

    assert.equal(masked, join(destDir, "fixtures.json"));
    const text = await readFile(masked, "utf8");
    assert.doesNotMatch(text, /expected/i);
    assert.match(text, /"input": "5"/);
    // The committed original is never modified.
    assert.match(await readFile(source, "utf8"), /expected/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("writeInputsOnlyFixtures refuses non-JSON rather than passing answers through", async () => {
  const dir = await mkdtemp(join(tmpdir(), "metabench-answers-bad-"));
  try {
    const source = join(dir, "fixtures.json");
    await writeFile(source, "expected_hex=deadbeef\n", "utf8");
    await assert.rejects(
      () => writeInputsOnlyFixtures(source, join(dir, "masked")),
      /refuses to mount an unmasked fixtures file/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// The point of doing this in the framework: a benchmark author gets the
// guarantee without writing any code. Every bundled fixtures file must survive
// masking with its inputs intact and its answers gone.
test("every bundled fixtures file masks cleanly and keeps its inputs", async () => {
  const dir = await mkdtemp(join(tmpdir(), "metabench-answers-bundled-"));
  let checked = 0;
  try {
    const suites = await readdir(join(repoRoot, "benchmarks"), { withFileTypes: true });
    for (const suite of suites.filter((entry) => entry.isDirectory())) {
      const tasks = await readdir(join(repoRoot, "benchmarks", suite.name), { withFileTypes: true });
      for (const task of tasks.filter((entry) => entry.isDirectory())) {
        const fixtures = join(repoRoot, "benchmarks", suite.name, task.name, "judge", "fixtures.json");
        let raw: string;
        try {
          raw = await readFile(fixtures, "utf8");
        } catch {
          continue; // benchmark has no fixtures file
        }
        const label = `${suite.name}/${task.name}`;
        const masked = await writeInputsOnlyFixtures(fixtures, join(dir, suite.name, task.name));
        const text = await readFile(masked, "utf8");
        assert.doesNotMatch(text, /"expected/i, `${label} masked fixtures still contain an answer`);
        // Masking must not empty the file: the compute step still needs its inputs.
        const before = JSON.parse(raw);
        const after = JSON.parse(text);
        assert.ok(
          JSON.stringify(after).length > JSON.stringify(before).length / 4,
          `${label} masking removed almost everything, not just answers`,
        );
        checked++;
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  assert.ok(checked >= 5, `expected several bundled fixtures files, masked ${checked}`);
});
