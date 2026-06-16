import type { BenchmarkManifest, Track } from "../benchmarks/manifest.js";
import type { HarnessPluginProvenance } from "../results/schema.js";
import type { CompletionContract } from "./completion.js";

export type ExitReason =
  | "success"
  | "budget_exhausted"
  | "agent_error"
  | "timeout"
  | "crashed";

export interface AdapterBudgets {
  wallClockSeconds: number;
  tokensIn?: number;
  tokensOut?: number;
  costUsd?: number;
}

export interface AdapterRunInput {
  prompt: string;
  workspaceDir: string;
  // Host path of the benchmark dir — it holds the reference solution, the
  // judge scripts, and (via the sibling _shared/) the answer fixtures. Provided
  // ONLY to trusted adapters (HarnessAdapter.trusted); real harnesses must
  // never receive it, so the agent under test cannot be pointed at the answers
  // while it solves.
  benchmarkDir?: string;
  manifest: BenchmarkManifest;
  track: Track;
  budgets: AdapterBudgets;
  env: {
    runId: string;
    logDir: string;
  };
}

export interface AdapterRunResult {
  exitReason: ExitReason;
  tokensIn: number;
  tokensOut: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  costUsd: number;
  wallClockSeconds: number;
  modelId?: string;
  rawTranscriptPath?: string;
  completion?: CompletionContract;
  completionErrors?: string[];
  finalMessage?: string;
  extra?: Record<string, unknown>;
  // Provenance for harnesses that load plugins/MCP servers (e.g. claude-code-ruflo).
  // The orchestrator copies this into result.harness.plugins.
  plugins?: HarnessPluginProvenance;
}

export interface HarnessAdapter {
  readonly name: string;
  // Trusted adapters receive benchmarkDir in AdapterRunInput (the echo adapter
  // copies the reference solution from it). Never set this on an adapter that
  // drives a real agent.
  readonly trusted?: boolean;
  // Plugin/MCP provenance captured at describe() time, so the orchestrator can
  // record it even on a repeat that fails before adapter.run returns a result.
  readonly plugins?: HarnessPluginProvenance;
  describe(): Promise<{ version: string }>;
  run(input: AdapterRunInput): Promise<AdapterRunResult>;
}
