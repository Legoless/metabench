import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";

// Room B executes agent-authored code: `judge.command` builds and runs the
// agent's output before (or while) grading it. So anything the framework hands
// that container is readable by the agent's own program — including, until this
// module existed, `$METABENCH_INPUTS` pointing straight at the committed
// fixtures with their `expected*` values. A solver that read it scored a
// perfect 1.0 without computing anything.
//
// Masking answers is therefore the framework's job, not each benchmark's:
// a benchmark author who forgets cannot be the reason a harness scores 100%.
// `$METABENCH_INPUTS` is inputs-only BY CONSTRUCTION; the full fixtures stay at
// /benchmark for the trusted grader.

// Fixture keys that carry an answer. Prefix-matched, case-insensitively, so
// `expected`, `expected_hex`, `expectedHash` and `expectedOutputs` are all
// covered by one rule that a new benchmark inherits for free.
const ANSWER_KEY_PREFIX = "expected";

function isAnswerKey(key: string): boolean {
  return key.toLowerCase().startsWith(ANSWER_KEY_PREFIX);
}

// Recursively drop every answer-bearing key, preserving everything else
// (inputs, names, ids, metadata) so the compute step still has its work list.
export function stripAnswerKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripAnswerKeys);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      if (isAnswerKey(key)) continue;
      out[key] = stripAnswerKeys(nested);
    }
    return out;
  }
  return value;
}

// Every answer-bearing key path still present. Used as a post-strip assertion:
// shipping answers must fail loudly rather than silently.
export function findAnswerKeys(value: unknown, path = "$"): string[] {
  if (Array.isArray(value)) {
    return value.flatMap((entry, index) => findAnswerKeys(entry, `${path}[${index}]`));
  }
  if (value !== null && typeof value === "object") {
    const found: string[] = [];
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      if (isAnswerKey(key)) found.push(`${path}.${key}`);
      else found.push(...findAnswerKeys(nested, `${path}.${key}`));
    }
    return found;
  }
  return [];
}

/**
 * Write an answers-stripped copy of `fixturesPath` into `destDir` and return its
 * path. This is what gets mounted as `$METABENCH_INPUTS`.
 *
 * Throws when the fixtures are not parseable JSON: passing the raw file through
 * would silently restore the leak, so refusing is the safe failure. It surfaces
 * as an infra error on the repeat rather than a benchmark scoring 1.0 for free.
 */
export async function writeInputsOnlyFixtures(
  fixturesPath: string,
  destDir: string,
): Promise<string> {
  const raw = await readFile(fixturesPath, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `cannot mask answers in ${fixturesPath}: fixtures are not valid JSON ` +
        `(${(err as Error).message}). $METABENCH_INPUTS is exposed to agent-authored ` +
        `code, so metabench refuses to mount an unmasked fixtures file.`,
    );
  }

  const stripped = stripAnswerKeys(parsed);
  const leaked = findAnswerKeys(stripped);
  if (leaked.length > 0) {
    throw new Error(
      `answer masking failed for ${fixturesPath}: ${leaked.join(", ")} survived the strip`,
    );
  }

  await mkdir(destDir, { recursive: true });
  // Keep the basename so a judge that logs the path still reads recognisably.
  const dest = join(destDir, basename(fixturesPath));
  await writeFile(dest, `${JSON.stringify(stripped, null, 2)}\n`, "utf8");
  return dest;
}
