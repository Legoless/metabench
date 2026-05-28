import type { BenchmarkManifest, Track } from "../benchmarks/manifest.js";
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
  benchmarkDir: string;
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
}

export interface HarnessAdapter {
  readonly name: string;
  describe(): Promise<{ version: string }>;
  run(input: AdapterRunInput): Promise<AdapterRunResult>;
}
