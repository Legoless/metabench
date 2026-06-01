import { readFile, writeFile } from "node:fs/promises";

// Derives an "inputs-only" view of a parity-fixtures file: the same structure
// with every expected value removed (any object key matching /expected/i, e.g.
// `expected_hex`). It is mounted into the isolated respond container — which runs
// the agent's code — so that container can feed the agent its inputs WITHOUT ever
// holding the answer key. The full fixtures (with expected) reach only the trusted
// judge step.
export async function deriveInputsFile(fixturesPath: string, outPath: string): Promise<void> {
  const data = JSON.parse(await readFile(fixturesPath, "utf8"));
  await writeFile(outPath, JSON.stringify(stripExpected(data), null, 2) + "\n", "utf8");
}

function stripExpected(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(stripExpected);
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      if (/expected/i.test(k)) continue;
      out[k] = stripExpected(val);
    }
    return out;
  }
  return v;
}
