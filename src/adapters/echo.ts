import { cp, mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { CompletionContract } from "./completion.js";
import type { AdapterRunInput, AdapterRunResult, HarnessAdapter } from "./types.js";

/**
 * Stub adapter used to validate the benchmark shell contract without paying for
 * a real agent run. Reference solutions live in judge/reference/ (trusted, Room B
 * only); the legacy reference/<instruction>/solution layout is still accepted.
 * New single-file diagnostics can synthesize output from judge/fixtures.json.
 */
export class EchoAdapter implements HarnessAdapter {
  readonly name = "echo";
  readonly settings = { effort: "not_applicable" as const };
  // Needs benchmarkDir to read trusted benchmark-side fixtures. Safe because no
  // agent code runs in this adapter.
  readonly trusted = true;

  async describe(): Promise<{ version: string }> {
    return { version: "0.1.0" };
  }

  async dispose(): Promise<void> {
    const error = process.env.METABENCH_TEST_ECHO_DISPOSE_ERROR;
    if (error) throw new Error(error);
  }

  async run(input: AdapterRunInput): Promise<AdapterRunResult> {
    const start = process.hrtime.bigint();
    if (!input.benchmarkDir) {
      throw new Error("echo adapter requires benchmarkDir (only provided to trusted adapters)");
    }
    const solutionDir = await findReferenceSolutionDir(input.benchmarkDir, input.instruction.id);
    if (await isDir(solutionDir)) {
      for (const rel of input.instruction.output.files) {
        const src = join(solutionDir, rel);
        const dst = join(input.workspaceDir, rel);
        await mkdir(dirname(dst), { recursive: true });
        await cp(src, dst, { recursive: false });
      }
    } else {
      await synthesizeFromJudgeFixtures(input);
    }

    const wallClockSeconds = Number((process.hrtime.bigint() - start) / 1_000_000n) / 1000;
    const completion: CompletionContract = {
      success: true,
      outputs: input.instruction.output.files,
    };
    return {
      exitReason: "success",
      tokensIn: 0,
      tokensOut: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      costUsd: 0,
      wallClockSeconds,
      modelId: "echo:trusted-fixture",
      completion,
    };
  }
}

async function synthesizeFromJudgeFixtures(input: AdapterRunInput): Promise<void> {
  if (!input.benchmarkDir) {
    throw new Error("echo adapter requires benchmarkDir (only provided to trusted adapters)");
  }
  if (input.instruction.language !== "text" || input.instruction.output.files.length !== 1) {
    throw new Error(
      "echo adapter requires judge/reference/<output files> (or a single text output with judge/fixtures.json.expected_hex)",
    );
  }
  const fixturesPath = join(input.benchmarkDir, "judge", "fixtures.json");
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(fixturesPath, "utf8"));
  } catch (err) {
    throw new Error(`echo adapter could not read ${fixturesPath}: ${(err as Error).message}`);
  }
  const expectedHex = (parsed as { expected_hex?: unknown }).expected_hex;
  if (typeof expectedHex !== "string" || !/^(?:[0-9a-fA-F]{2})*$/.test(expectedHex)) {
    throw new Error(
      "echo adapter requires judge/reference/<output files> or judge/fixtures.json.expected_hex",
    );
  }
  const rel = input.instruction.output.files[0]!;
  const dst = join(input.workspaceDir, rel);
  await mkdir(dirname(dst), { recursive: true });
  await writeFile(dst, Buffer.from(expectedHex, "hex").toString("utf8"), "utf8");
}

async function findReferenceSolutionDir(benchmarkDir: string, id: string): Promise<string> {
  // Preferred location: judge/reference. The judge folder is trusted and only
  // ever mounted in Room B, so a reference solution there proves the judge can
  // award 1.0 without ever being visible to the agent in Room A. The legacy
  // top-level reference/ dir is also rejected by `benchmark validate` (it is not
  // a manifest-referenced root entry), which is why nothing could run under echo.
  const modern = join(benchmarkDir, "judge", "reference", id);
  if (await isDir(modern)) return modern;
  const modernFlat = join(benchmarkDir, "judge", "reference");
  if (await isDir(modernFlat)) return modernFlat;
  const direct = join(benchmarkDir, "reference", id, "solution");
  if (await isDir(direct)) return direct;
  const referenceDir = join(benchmarkDir, "reference");
  try {
    const matches = [];
    for (const entry of await readdir(referenceDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const solution = join(referenceDir, entry.name, "solution");
      if (await isDir(solution)) matches.push(solution);
    }
    if (matches.length === 1) return matches[0]!;
  } catch {
    // fall through to the direct path so the caller can synthesize or fail.
  }
  return direct;
}

async function isDir(path: string): Promise<boolean> {
  try {
    const s = await stat(path);
    return s.isDirectory();
  } catch {
    return false;
  }
}
