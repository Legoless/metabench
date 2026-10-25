import type { BenchmarkManifest, Instruction, NetworkMode } from "../benchmarks/manifest.js";
import type { HarnessExecutionSettings, HarnessPluginProvenance } from "../results/schema.js";
import type { DockerImageIdentity } from "../runner/docker.js";
import type { CompletionContract } from "./completion.js";
import type { SecretRegistry } from "./secrets.js";

export type ExitReason =
  | "success"
  | "agent_error"
  // The provider blocked the request on policy grounds. Not a coding outcome:
  // excluded from correctness statistics rather than scored zero.
  | "model_refusal"
  | "crashed";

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
  // Harness execution context. Real harnesses receive this; trusted adapters that
  // do not launch an agent CLI may ignore it.
  network?: AdapterNetwork;
  env: {
    runId: string;
    logDir: string;
    // Agent-phase deadline (30m by default, benchmark `agent.timeout`, or the
    // runtime env override). Adapters pass it to waitForLaunchExit; on expiry
    // the CLI is killed; adapters decide whether a surviving workspace is
    // gradable. Absent means no deadline (tests, echo).
    agentTimeoutMs?: number;
  };
  // Shared per-repeat registry. Adapters add every credential value they
  // actually forward so both streaming logs and result persistence can redact
  // exact matches without guessing at secret-shaped text.
  secrets: SecretRegistry;
}

// Usage attributed to one model the harness invoked. costUsd is present only
// when the harness reports a per-model dollar figure.
export interface AdapterModelUsage {
  modelId: string;
  tokensIn: number;
  tokensOut: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  costUsd?: number;
}

export interface AdapterRunResult {
  exitReason: ExitReason;
  tokensIn: number;
  tokensOut: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  costUsd: number;
  // False when the harness exposes token usage but no machine-readable dollar
  // total. costUsd remains zero for the canonical numeric payload; consumers
  // must omit it from cost statistics instead of treating that zero as free.
  costUsdAvailable?: boolean;
  // False when token capture is missing or partial. Counters remain available
  // for diagnostics but must not be aggregated or priced as complete usage.
  usageComplete?: boolean;
  wallClockSeconds: number;
  // Per-model breakdown when the harness can attribute usage to the models it
  // invoked (subagents, multi-model steps, custom usage files). The flat totals
  // above stay authoritative; consumers fall back to them + modelId when absent.
  models?: AdapterModelUsage[];
  modelId?: string;
  rawTranscriptPath?: string;
  // Directory under logDir containing redacted harness session journals,
  // subagent transcripts, and tool-output sidecars archived before home cleanup.
  sessionsPath?: string;
  completion?: CompletionContract;
  completionErrors?: string[];
  finalMessage?: string;
  extra?: Record<string, unknown>;
  // Provenance for harnesses that load plugins/MCP servers (e.g. claude-code-omc).
  // The orchestrator copies this into result.harness.plugins.
  plugins?: HarnessPluginProvenance;
}

export interface HarnessAdapter {
  readonly settings: HarnessExecutionSettings;
  readonly name: string;
  // Trusted adapters receive benchmarkDir in AdapterRunInput. Never set this on
  // an adapter that drives a real agent.
  readonly trusted?: boolean;
  // Plugin/MCP provenance captured at describe() time, so the orchestrator can
  // record it even on a repeat that fails before adapter.run returns a result.
  readonly plugins?: HarnessPluginProvenance;
  describe(ctx?: DescribeContext): Promise<{ version: string }>;
  run(input: AdapterRunInput): Promise<AdapterRunResult>;
  dispose?(): Promise<void>;
}
