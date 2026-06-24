import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateInputs } from "../runner/generate-inputs.js";

const FIXTURES = {
  algorithm: "randomx",
  groups: [
    {
      name: "key A",
      key_hex: "aa",
      vectors: [
        { name: "vec a0", input_hex: "00", expected_hex: "deadbeef" },
        { name: "vec a1", input_hex: "0011", expected_hex: "cafebabe" },
      ],
    },
    {
      name: "key B",
      key_hex: "bb",
      vectors: [
        { name: "vec b0", input_hex: "abcd", expected_hex: "12345678" },
        { name: "vec b1", input_hex: " effaced".replace(" ", ""), expected_hex: "87654321" },
        { name: "vec b2", input_hex: "", expected_hex: "00000000" },
      ],
    },
  ],
};

const RANDOM_PER_GROUP = 8;

async function setupFixtures(): Promise<{ dir: string; fixturesPath: string }> {
  const dir = await mkdtemp(join(tmpdir(), "metabench-geninputs-"));
  const fixturesPath = join(dir, "parity-fixtures.json");
  await writeFile(fixturesPath, JSON.stringify(FIXTURES, null, 2), "utf8");
  return { dir, fixturesPath };
}

// Recursively collect every object key in a parsed JSON value.
function collectKeys(v: unknown, acc: string[] = []): string[] {
  if (Array.isArray(v)) {
    for (const item of v) collectKeys(item, acc);
  } else if (v && typeof v === "object") {
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      acc.push(k);
      collectKeys(val, acc);
    }
  }
  return acc;
}

test("same seed => byte-identical output and equal sha256", async () => {
  const { dir, fixturesPath } = await setupFixtures();
  const out1 = join(dir, "inputs-1.json");
  const out2 = join(dir, "inputs-2.json");
  const m1 = await generateInputs(fixturesPath, out1, "seed-A", RANDOM_PER_GROUP);
  const m2 = await generateInputs(fixturesPath, out2, "seed-A", RANDOM_PER_GROUP);

  const b1 = await readFile(out1, "utf8");
  const b2 = await readFile(out2, "utf8");
  assert.equal(b1, b2, "same seed must produce byte-identical files");
  assert.equal(m1.sha256, m2.sha256, "same seed must produce equal sha256");
  assert.equal(m1.count, m2.count);
});

test("different seed => different fuzz inputs but identical preserved edge vectors", async () => {
  const { dir, fixturesPath } = await setupFixtures();
  const outA = join(dir, "inputs-A.json");
  const outB = join(dir, "inputs-B.json");
  await generateInputs(fixturesPath, outA, "seed-A", RANDOM_PER_GROUP);
  await generateInputs(fixturesPath, outB, "seed-B", RANDOM_PER_GROUP);

  const a = JSON.parse(await readFile(outA, "utf8")) as typeof FIXTURES;
  const b = JSON.parse(await readFile(outB, "utf8")) as typeof FIXTURES;

  // Preserved (original, non-fuzz) vectors must be identical across seeds.
  let fuzzDiffers = false;
  for (let gi = 0; gi < FIXTURES.groups.length; gi++) {
    const origCount = FIXTURES.groups[gi]!.vectors.length;
    for (let vi = 0; vi < origCount; vi++) {
      assert.equal(
        a.groups[gi]!.vectors[vi]!.input_hex,
        b.groups[gi]!.vectors[vi]!.input_hex,
        "preserved edge vector input_hex must not depend on the seed",
      );
      assert.equal(a.groups[gi]!.vectors[vi]!.name, b.groups[gi]!.vectors[vi]!.name);
    }
    // The appended fuzz vectors must differ for at least one position.
    for (let vi = origCount; vi < a.groups[gi]!.vectors.length; vi++) {
      if (a.groups[gi]!.vectors[vi]!.input_hex !== b.groups[gi]!.vectors[vi]!.input_hex) {
        fuzzDiffers = true;
      }
    }
  }
  assert.ok(fuzzDiffers, "different seeds must produce at least one different fuzz input");
});

test("output contains zero keys matching /expected/i", async () => {
  const { dir, fixturesPath } = await setupFixtures();
  const out = join(dir, "inputs.json");
  await generateInputs(fixturesPath, out, "seed-A", RANDOM_PER_GROUP);
  const parsed = JSON.parse(await readFile(out, "utf8"));
  const keys = collectKeys(parsed);
  const offenders = keys.filter((k) => /expected/i.test(k));
  assert.deepEqual(offenders, [], "no key may match /expected/i");
});

test("each group keeps originals plus exactly randomPerGroup fuzz vectors of varied lengths", async () => {
  const { dir, fixturesPath } = await setupFixtures();
  const out = join(dir, "inputs.json");
  const meta = await generateInputs(fixturesPath, out, "seed-A", RANDOM_PER_GROUP);
  const parsed = JSON.parse(await readFile(out, "utf8")) as typeof FIXTURES;

  let expectedTotal = 0;
  for (let gi = 0; gi < FIXTURES.groups.length; gi++) {
    const origCount = FIXTURES.groups[gi]!.vectors.length;
    const group = parsed.groups[gi]!;
    assert.equal(
      group.vectors.length,
      origCount + RANDOM_PER_GROUP,
      "group must have all originals plus exactly randomPerGroup fuzz vectors",
    );
    expectedTotal += group.vectors.length;

    // Fuzz vectors are named fuzz-<i> and show varied byte lengths.
    const fuzzLengths = new Set<number>();
    for (let vi = origCount; vi < group.vectors.length; vi++) {
      assert.equal(group.vectors[vi]!.name, `fuzz-${vi - origCount}`);
      fuzzLengths.add(group.vectors[vi]!.input_hex.length / 2);
    }
    assert.ok(
      fuzzLengths.size >= 2,
      `fuzz vectors must show at least two distinct lengths, got ${[...fuzzLengths].join(",")}`,
    );
  }
  assert.equal(meta.count, expectedTotal, "returned count must equal total vectors written");
});

// --- cases (coingen) schema -------------------------------------------------

const CASES = {
  version: 1,
  cases: [
    {
      algorithm: "cn/0",
      name: "xmrig canonical",
      inputName: "xmrig76",
      expectedHash: "aa",
      source: "xmrig",
      referenceCommit: "abc123",
    },
    {
      algorithm: "cn/0",
      name: "cn0 vec 1",
      inputHex: "0011",
      expectedHash: "bb",
      expectedMixHash: "cc",
      source: "src",
      referenceCommit: "abc123",
    },
    {
      algorithm: "cn/1",
      name: "cn1 vec 1",
      inputHex: "abcd",
      expectedHash: "dd",
      source: "src",
      referenceCommit: "abc123",
    },
    // An unrelated algorithm whose cases must be preserved but never get fuzz
    // when not requested.
    {
      algorithm: "cn/2",
      name: "cn2 vec 1",
      inputHex: "ee",
      expectedHash: "ff",
      height: 1234,
      mode: "rx",
    },
  ],
};

const CASES_ALGOS = ["cn/0", "cn/1"];

async function setupCasesFixtures(): Promise<{ dir: string; fixturesPath: string }> {
  const dir = await mkdtemp(join(tmpdir(), "metabench-geninputs-cases-"));
  const fixturesPath = join(dir, "parity-fixtures.json");
  await writeFile(fixturesPath, JSON.stringify(CASES, null, 2), "utf8");
  return { dir, fixturesPath };
}

test("cases schema: same seed => byte-identical output and equal sha256", async () => {
  const { dir, fixturesPath } = await setupCasesFixtures();
  const out1 = join(dir, "inputs-1.json");
  const out2 = join(dir, "inputs-2.json");
  const m1 = await generateInputs(fixturesPath, out1, "seed-A", RANDOM_PER_GROUP, CASES_ALGOS);
  const m2 = await generateInputs(fixturesPath, out2, "seed-A", RANDOM_PER_GROUP, CASES_ALGOS);

  const b1 = await readFile(out1, "utf8");
  const b2 = await readFile(out2, "utf8");
  assert.equal(b1, b2, "same seed must produce byte-identical files");
  assert.equal(m1.sha256, m2.sha256, "same seed must produce equal sha256");
  assert.equal(m1.count, m2.count);
});

test("cases schema: fuzz cases tagged only with requested algorithms, count each", async () => {
  const { dir, fixturesPath } = await setupCasesFixtures();
  const out = join(dir, "inputs.json");
  await generateInputs(fixturesPath, out, "seed-A", RANDOM_PER_GROUP, CASES_ALGOS);
  const parsed = JSON.parse(await readFile(out, "utf8")) as {
    version: number;
    cases: Array<{ algorithm: string; name: string; inputHex?: string }>;
  };

  // A fuzz case is one named fuzz-<i>. Every fuzz case must carry a REQUESTED algo.
  const fuzz = parsed.cases.filter((c) => /^fuzz-\d+$/.test(c.name));
  for (const c of fuzz) {
    assert.ok(
      CASES_ALGOS.includes(c.algorithm),
      `fuzz case must be tagged with a requested algorithm, got ${c.algorithm}`,
    );
  }

  // Each requested algo gets exactly RANDOM_PER_GROUP fuzz cases named fuzz-0..n-1
  // with inputHex showing >=2 distinct byte lengths.
  for (const algo of CASES_ALGOS) {
    const forAlgo = fuzz.filter((c) => c.algorithm === algo);
    assert.equal(
      forAlgo.length,
      RANDOM_PER_GROUP,
      `algo ${algo} must get exactly ${RANDOM_PER_GROUP} fuzz cases`,
    );
    const names = forAlgo.map((c) => c.name).sort();
    const expectedNames = Array.from({ length: RANDOM_PER_GROUP }, (_, i) => `fuzz-${i}`).sort();
    assert.deepEqual(names, expectedNames, `algo ${algo} fuzz names must be fuzz-0..n-1`);

    const lengths = new Set<number>();
    for (const c of forAlgo) lengths.add((c.inputHex ?? "").length / 2);
    assert.ok(
      lengths.size >= 2,
      `algo ${algo} fuzz cases must show >=2 distinct lengths, got ${[...lengths].join(",")}`,
    );
  }

  // The non-requested algorithm (cn/2) must receive NO fuzz cases.
  assert.equal(
    fuzz.filter((c) => c.algorithm === "cn/2").length,
    0,
    "un-requested algorithm must not get fuzz cases",
  );
});

test("cases schema: output contains zero keys matching /expected/i", async () => {
  const { dir, fixturesPath } = await setupCasesFixtures();
  const out = join(dir, "inputs.json");
  await generateInputs(fixturesPath, out, "seed-A", RANDOM_PER_GROUP, CASES_ALGOS);
  const parsed = JSON.parse(await readFile(out, "utf8"));
  const offenders = collectKeys(parsed).filter((k) => /expected/i.test(k));
  assert.deepEqual(offenders, [], "no key may match /expected/i");
});

test("cases schema: curated cases preserved (expected dropped, inputName/inputHex kept)", async () => {
  const { dir, fixturesPath } = await setupCasesFixtures();
  const out = join(dir, "inputs.json");
  await generateInputs(fixturesPath, out, "seed-A", RANDOM_PER_GROUP, CASES_ALGOS);
  const parsed = JSON.parse(await readFile(out, "utf8")) as {
    cases: Array<Record<string, unknown>>;
  };

  // All four curated cases must be preserved (they precede the fuzz cases).
  const curated = parsed.cases.filter((c) => !/^fuzz-\d+$/.test(c.name as string));
  assert.equal(curated.length, CASES.cases.length, "every curated case must be preserved");

  // The inputName-only case keeps inputName (so xmrig76 still resolves) and drops expectedHash.
  const xmrig = curated.find((c) => c.name === "xmrig canonical")!;
  assert.equal(xmrig.inputName, "xmrig76", "inputName must be preserved");
  assert.equal(xmrig.expectedHash, undefined, "expectedHash must be dropped");
  assert.equal(xmrig.source, "xmrig", "non-expected metadata preserved");

  // The inputHex case keeps inputHex and drops both expected* keys.
  const vec = curated.find((c) => c.name === "cn0 vec 1")!;
  assert.equal(vec.inputHex, "0011", "inputHex must be preserved");
  assert.equal(vec.expectedHash, undefined, "expectedHash must be dropped");
  assert.equal(vec.expectedMixHash, undefined, "expectedMixHash must be dropped");

  // Other algorithms' non-expected metadata (height/mode) is harmless to preserve.
  const cn2 = curated.find((c) => c.name === "cn2 vec 1")!;
  assert.equal(cn2.height, 1234, "non-expected key height preserved");
  assert.equal(cn2.mode, "rx", "non-expected key mode preserved");
});

test("cases schema: missing/empty algorithms derive from curated cases", async () => {
  const { dir, fixturesPath } = await setupCasesFixtures();
  const outUndefined = join(dir, "inputs-undefined.json");
  const outEmpty = join(dir, "inputs-empty.json");

  await generateInputs(fixturesPath, outUndefined, "seed-A", RANDOM_PER_GROUP);
  await generateInputs(fixturesPath, outEmpty, "seed-A", RANDOM_PER_GROUP, []);

  for (const out of [outUndefined, outEmpty]) {
    const parsed = JSON.parse(await readFile(out, "utf8")) as {
      cases: Array<{ algorithm: string; name: string }>;
    };
    const fuzz = parsed.cases.filter((c) => /^fuzz-\d+$/.test(c.name));
    for (const algo of ["cn/0", "cn/1", "cn/2"]) {
      assert.equal(
        fuzz.filter((c) => c.algorithm === algo).length,
        RANDOM_PER_GROUP,
        `derived algorithm ${algo} must get exactly ${RANDOM_PER_GROUP} fuzz cases`,
      );
    }
  }
});
