import { readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";

// Generates a per-run-random, SEEDED inputs-only fixtures file for the
// reference-as-oracle correctness path. It preserves every committed curated
// vector/case (inputs only — every `expected*` key is dropped) so regression edge
// cases still run, then appends fuzz vectors whose bytes are derived
// deterministically from `seedHex`. All randomness is seed-derived, so the same
// seed reproduces byte-identical output — and the written JSON contains ZERO keys
// matching /expected/i, exactly like deriveInputsFile's output.
//
// Two fixture schemas are supported, chosen by the parsed shape:
//   - groups schema (mining/randomx): {algorithm, groups:[{name, key_hex,
//     vectors:[{name, input_hex, expected_hex?}]}]}. The committed `key_hex`
//     groups are kept verbatim (a RandomX cache build per key is expensive, so we
//     do NOT invent random keys); `randomPerGroup` fuzz vectors are appended per
//     group. `algorithms` is ignored. Output stays byte-identical to before.
//   - cases schema (coingen): {version, cases:[{algorithm, name?, inputName?,
//     inputHex?, expected*?, ...}]}. A flat list across many algorithms. Each
//     curated case is preserved (expected* dropped); then for EACH requested
//     algorithm `randomPerGroup` fuzz cases are appended ({algorithm, name:
//     `fuzz-<i>`, inputHex}). When `algorithms` is omitted, the list is derived
//     from the curated cases.
//
// Returns the vector/case count and the sha256 of the written bytes (recorded
// host-side in inputs-seed.json for reproducibility; never mounted into respond).

// Varied input lengths (bytes) so fuzz vectors exercise empty/odd/block-aligned
// sizes — length diversity catches partial or block-boundary-only implementations.
const LENGTHS = [0, 1, 2, 17, 31, 32, 33, 64, 127, 200];

interface FixtureVector {
  name: string;
  input_hex: string;
  expected_hex?: string;
}
interface FixtureGroup {
  name: string;
  key_hex: string;
  vectors: FixtureVector[];
}
interface FixtureFile {
  algorithm: string;
  groups: FixtureGroup[];
}

export async function generateInputs(
  fixturesPath: string,
  outPath: string,
  seedHex: string,
  randomPerGroup: number,
  algorithms?: string[],
): Promise<{ count: number; sha256: string }> {
  const data = JSON.parse(await readFile(fixturesPath, "utf8")) as Record<string, unknown>;

  // Deterministic counter-mode PRNG: every byte derives from seedHex + a counter,
  // hashed with sha256. No nondeterministic entropy anywhere. Shared by both
  // schema branches; the counter starts at 0 and is consumed left-to-right.
  let counter = 0;
  function nextBytes(n: number): Buffer {
    const blocks: Buffer[] = [];
    let have = 0;
    while (have < n) {
      const block = createHash("sha256").update(`${seedHex}:${counter++}`).digest();
      blocks.push(block);
      have += block.length;
    }
    return Buffer.concat(blocks).subarray(0, n);
  }

  let outObj: unknown;

  if (Array.isArray(data.groups)) {
    // groups schema (mining/randomx) — byte-identical to the original behavior.
    const file = data as unknown as FixtureFile;
    let count = 0;
    const groups = file.groups.map((group) => {
      // Preserve curated vectors as FRESH {name, input_hex} objects — this drops
      // expected_hex (and any other expected_* key) by construction.
      const vectors: { name: string; input_hex: string }[] = group.vectors.map((v) => ({
        name: v.name,
        input_hex: v.input_hex,
      }));
      for (let i = 0; i < randomPerGroup; i++) {
        const len = LENGTHS[nextBytes(1)[0]! % LENGTHS.length]!;
        vectors.push({ name: `fuzz-${i}`, input_hex: nextBytes(len).toString("hex") });
      }
      count += vectors.length;
      // Keep group.name and group.key_hex unchanged; do NOT generate random keys.
      return { name: group.name, key_hex: group.key_hex, vectors };
    });
    outObj = { algorithm: file.algorithm, groups };
    const bytes = JSON.stringify(outObj, null, 2) + "\n";
    await writeFile(outPath, bytes, "utf8");
    return { count, sha256: createHash("sha256").update(bytes).digest("hex") };
  }

  if (Array.isArray(data.cases)) {
    // cases schema (coingen) — flat list across many algorithms.
    const cases = data.cases as Array<Record<string, unknown>>;
    const selectedAlgorithms = algorithms && algorithms.length > 0
      ? algorithms
      : [...new Set(cases.map((c) => c.algorithm).filter((a): a is string => typeof a === "string"))];
    if (selectedAlgorithms.length === 0) {
      throw new Error("generateInputs: cases fixtures must contain at least one algorithm");
    }
    // Preserve every curated case as a FRESH object, dropping any key matching
    // /expected/i (mirrors deriveInputsFile/stripExpected). Keeps algorithm, name,
    // inputName, inputHex, source, referenceCommit, and any other non-expected key.
    const preserved: Array<Record<string, unknown>> = cases.map((c) => {
      const fresh: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(c)) {
        if (/expected/i.test(k)) continue;
        fresh[k] = v;
      }
      return fresh;
    });
    // For EACH requested algorithm, append `randomPerGroup` fuzz cases. The cases
    // schema uses camelCase `inputHex` (NOT `input_hex`); the harness/oracle read it.
    const fuzz: Array<Record<string, unknown>> = [];
    for (const algo of selectedAlgorithms) {
      for (let i = 0; i < randomPerGroup; i++) {
        const len = LENGTHS[nextBytes(1)[0]! % LENGTHS.length]!;
        fuzz.push({ algorithm: algo, name: `fuzz-${i}`, inputHex: nextBytes(len).toString("hex") });
      }
    }
    outObj = { version: data.version, cases: [...preserved, ...fuzz] };
    const bytes = JSON.stringify(outObj, null, 2) + "\n";
    await writeFile(outPath, bytes, "utf8");
    return {
      count: preserved.length + fuzz.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    };
  }

  throw new Error(
    `generateInputs: unrecognized fixtures schema at ${fixturesPath} ` +
      "(expected a `groups` array or a `cases` array).",
  );
}
