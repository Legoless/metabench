import type { BenchmarkManifest, Instruction, NetworkMode } from "../benchmarks/manifest.js";
import type { HarnessPluginProvenance } from "../results/schema.js";
import type { DockerImageIdentity } from "../runner/docker.js";
import type { CompletionContract } from "./completion.js";

export type ExitReason =
  | "success"
  | "budget_exhausted"
  | "agent_error"
  | "timeout"
  | "crashed";

export interface AdapterBudgets {
  // Optional agent wall-clock budget. When unset, the agent run is not timed out.
  wallClockSeconds?: number;
  tokensIn?: number;
  tokensOut?: number;
  costUsd?: number;
}

// How the agent CLI's network is governed for this run. Real harnesses receive
// containerize:true even for mode "open"; open controls egress, not host
// execution. The egress gateway fields are present only for restricted modes.
export interface AdapterNetwork {
  mode: NetworkMode;
  // Run the agent CLI in a container (filesystem isolation). The orchestrator
  // sets this for every non-trusted harness. The egress fields below are present
  // only with the gateway (restricted mode); an open-egress container runs on the
  // default Docker network with no proxy.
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
  // The benchmark's answer-free agent-stage image. A containerized harness layers
  // its CLI onto this to build the composed "agent" image, so the agent solves
  // WITH the benchmark toolchain (the trusted grading stages run the same image
  // without the CLI). Absent for trusted/host-path adapters that ignore it.
  agentImage?: DockerImageIdentity;
  // The benchmark's "<suite>-<task>" slug. A containerized harness names its
  // composed agent image metabench-agent-<harness>-<benchmarkSlug>, so a matrix
  // gives each harness one agent image over the single shared benchmark image.
  benchmarkSlug?: string;
}

export interface AdapterRunInput {
  prompt: string;
  workspaceDir: string;
  // Host path of the benchmark dir — it holds judge scripts and fixtures.
  // Provided ONLY to trusted adapters (HarnessAdapter.trusted); real harnesses
  // must never receive it, so the agent under test cannot be pointed at the
  // answers while it solves.
  benchmarkDir?: string;
  manifest: BenchmarkManifest;
  instruction: Instruction;
  budgets: AdapterBudgets;
  // Harness execution context. Real harnesses receive this; trusted adapters that
  // do not launch an agent CLI may ignore it.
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
  // Trusted adapters receive benchmarkDir in AdapterRunInput. Never set this on
  // an adapter that drives a real agent.
  readonly trusted?: boolean;
  // Plugin/MCP provenance captured at describe() time, so the orchestrator can
  // record it even on a repeat that fails before adapter.run returns a result.
  readonly plugins?: HarnessPluginProvenance;
  describe(ctx?: DescribeContext): Promise<{ version: string }>;
  run(input: AdapterRunInput): Promise<AdapterRunResult>;
}
