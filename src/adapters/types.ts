import type { BenchmarkManifest, NetworkMode, Track } from "../benchmarks/manifest.js";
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

// How the agent CLI's network is governed for this run. Present (with a docker
// network + proxy) only when the benchmark requested a restricted mode AND the
// egress gateway is up; absent or mode "open" => the host-spawn, full-network
// path. The adapter maps this to a LaunchNetwork.
export interface AdapterNetwork {
  mode: NetworkMode;
  // Run the agent CLI in a container (filesystem isolation) — true for any
  // restricted mode AND for sandbox-only (mode "open" + sandbox). The egress
  // fields below are present only with the gateway (restricted mode); a
  // sandbox-only container runs on the default network with no proxy.
  containerize: boolean;
  dockerNetwork?: string; // the --internal network the agent container attaches to
  proxyUrl?: string;      // HTTP(S)_PROXY value (the egress allowlist)
  allow: string[];        // resolved allowlist (provenance)
  logPath?: string;       // host path of the proxy audit log (gateway only)
  dns?: string;           // optional black-hole DNS for the agent container
}

// Context the orchestrator passes to describe() (once, before the timed loop) so
// a harness can do container-mode setup — build its image, synthesize a config
// dir — outside the measured window. Optional everywhere (echo ignores it).
export interface DescribeContext {
  network?: { mode: NetworkMode; sandbox?: boolean };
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
  // Restricted-network execution context (absent => host-spawn, full network).
  network?: AdapterNetwork;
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
  describe(ctx?: DescribeContext): Promise<{ version: string }>;
  run(input: AdapterRunInput): Promise<AdapterRunResult>;
}
