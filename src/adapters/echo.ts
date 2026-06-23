import { cp, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { CompletionContract } from "./completion.js";
import type { AdapterRunInput, AdapterRunResult, HarnessAdapter } from "./types.js";

/**
 * Stub adapter used to validate the benchmark shell contract without paying for
 * a real agent run. Legacy benchmarks can still provide reference/<track>/solution.
 * New single-file diagnostics can synthesize output from judge/fixtures.json.
 */
export class EchoAdapter implements HarnessAdapter {
  readonly name = "echo";
  // Needs benchmarkDir to read trusted benchmark-side fixtures. Safe because no
  // agent code runs in this adapter.
  readonly trusted = true;

  async describe(): Promise<{ version: string }> {
    return { version: "0.1.0" };
  }

  async run(input: AdapterRunInput): Promise<AdapterRunResult> {
    const start = process.hrtime.bigint();
    if (!input.benchmarkDir) {
      throw new Error("echo adapter requires benchmarkDir (only provided to trusted adapters)");
    }
    const solutionDir = join(input.benchmarkDir, "reference", input.track.id, "solution");
    if (await isDir(solutionDir)) {
      for (const rel of input.track.agent_must_produce) {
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
      schema: "metabench/completion/v1",
      implementations: input.track.agent_must_produce.map((file) => ({
        language: input.track.language,
        file,
      })),
      notes: "Synthesized by echo adapter from manifest.agent_must_produce.",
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
  if (input.track.language !== "text" || input.track.agent_must_produce.length !== 1) {
    throw new Error(
      "echo adapter requires legacy reference/<track>/solution or a single text output with judge/fixtures.json.expected_hex",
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
      "echo adapter requires legacy reference/<track>/solution or judge/fixtures.json.expected_hex",
    );
  }
  const rel = input.track.agent_must_produce[0]!;
  const dst = join(input.workspaceDir, rel);
  await mkdir(dirname(dst), { recursive: true });
  await writeFile(dst, Buffer.from(expectedHex, "hex").toString("utf8"), "utf8");
}

async function isDir(path: string): Promise<boolean> {
  try {
    const s = await stat(path);
    return s.isDirectory();
  } catch {
    return false;
  }
}
