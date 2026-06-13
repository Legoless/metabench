import { cp, mkdir, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { CompletionContract } from "./completion.js";
import type { AdapterRunInput, AdapterRunResult, HarnessAdapter } from "./types.js";

/**
 * Stub adapter that copies a known-good solution from the benchmark's
 * reference/<track>/solution/ directory into the agent_must_produce paths.
 * Used to validate the test+perf shell contract without paying for a real
 * agent run.
 */
export class EchoAdapter implements HarnessAdapter {
  readonly name = "echo";
  // Needs benchmarkDir to copy the reference solution — safe because no agent
  // code runs in this adapter.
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
    await assertDir(solutionDir, `echo adapter requires ${solutionDir}`);

    for (const rel of input.track.agent_must_produce) {
      const src = join(solutionDir, rel);
      const dst = join(input.workspaceDir, rel);
      await mkdir(dirname(dst), { recursive: true });
      await cp(src, dst, { recursive: false });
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
      modelId: "echo:reference-copy",
      completion,
    };
  }
}

async function assertDir(path: string, message: string): Promise<void> {
  try {
    const s = await stat(path);
    if (!s.isDirectory()) throw new Error(message);
  } catch {
    throw new Error(message);
  }
}
