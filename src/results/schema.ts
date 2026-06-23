import { z } from "zod";

export const TestFailureSchema = z.object({
  name: z.string(),
  expected: z.string().optional(),
  actual: z.string().optional(),
  message: z.string().optional(),
});

export const TestResultSchema = z.object({
  passed: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
  failures: z.array(TestFailureSchema).default([]),
  duration_seconds: z.number().nonnegative().default(0),
  // Optional simplified scoring contract. `completion` is normalized to
  // 0..100; `score` is a benchmark-defined deterministic number, reported only
  // by benchmarks where a scalar score is meaningful.
  completion: z.number().finite().min(0).max(100).optional(),
  score: z.number().finite().optional(),
  score_label: z.string().min(1).optional(),
  // Set by the orchestrator (not benchmark scripts) when grading was skipped:
  // invalid completion contract, missing required files, tamper-check failure,
  // or an agent-stage (respond/test) contract violation.
  skipped_reason: z.string().optional(),
});

export const PerfResultSchema = z.object({
  hashes_per_second: z.number().nonnegative(),
  wall_clock_seconds: z.number().nonnegative(),
  threads: z.number().int().positive().default(1),
  duration_seconds: z.number().nonnegative().default(0),
  samples: z.array(z.number()).optional(),
});

export type TestResultJson = z.infer<typeof TestResultSchema>;
export type PerfResultJson = z.infer<typeof PerfResultSchema>;
export type TestFailureJson = z.infer<typeof TestFailureSchema>;

export interface AgentClaimedImplementation {
  language: string;
  file: string;
  symbol?: string;
  module?: string;
  description?: string;
}

export interface AgentClaim {
  contract_present: boolean;
  contract_valid: boolean;
  errors: string[];
  implementations: AgentClaimedImplementation[];
  files_unverified: string[];
  notes?: string;
}

// Provenance of plugins/MCP/skills loaded into a harness (claude-code-ruflo,
// codex, …). Recorded so an augmented run is distinguishable from a bare one,
// with the resolved versions it actually ran. Shared across CLIs.
export interface HarnessPluginProvenance {
  // Isolated config dir the extensions were installed into, host config
  // untouched (CLAUDE_CONFIG_DIR for claude-code, CODEX_HOME for codex). The
  // whole block is present only when extension work was configured and
  // completed; within it, config_dir is always set.
  config_dir: string;
  // Marketplaces added (claude-code: from `plugin marketplace list --json`;
  // codex: the configured sources).
  marketplaces: { name?: string; source?: string }[];
  // Plugins installed and their resolved versions (`plugin list --json`).
  installed: { id: string; version?: string; enabled?: boolean }[];
  // MCP server names registered into the isolated config.
  mcp_servers: string[];
  // Standalone skills copied into the isolated config's skills/ dir (name + resolved source).
  skills: { name: string; source: string }[];
  // Harness config applied for the run — Codex `-c key=value` TOML overrides
  // (model_reasoning_effort, …) or an opencode.json config object. Absent when none.
  config?: Record<string, unknown>;
}

export interface RunResult {
  schema: "metabench/result/v1";
  run_id: string;
  repeat_index: number;
  timestamp: string;
  metabench: { version: string; commit?: string };
  host: { os: string; arch: string; cpu: string; cores: number };
  benchmark: {
    suite: string;
    task: string;
    track: string;
    manifest_sha: string;
    // Composite fingerprint of the whole benchmark dir + suite _shared/ —
    // unlike manifest_sha it changes when the Dockerfile, scripts, workspace
    // template, reference, or fixtures change. When the workspace is sourced from
    // a git repo (workspace_repo), the resolved commit is folded in too, so a
    // moving upstream HEAD changes content_sha (see execution.workspace_repo).
    content_sha: string;
  };
  harness: {
    name: string;
    version: string;
    model?: string;
    // Set when the harness CLI did not recognize the pinned model id and fell back
    // to default metadata (codex) — a strong signal the run may be degraded.
    model_unrecognized?: boolean;
    plugins?: HarnessPluginProvenance;
  };
  // How this run actually executed — consumers must not compare sandboxed and
  // host-mode scores as if they were equivalent.
  execution: {
    docker_enabled: boolean;
    // respond/judge split active AND docker on; the isolation guarantee is docker-only.
    isolated: boolean;
    // The agent CLI ran inside a container (filesystem isolation — only /workspace
    // mounted, so it could not read the reference/fixtures). True for any
    // restricted network mode and for sandbox-only runs; false on the host path.
    harness_sandboxed?: boolean;
    // Agent-phase network policy as ENFORCED (not merely declared). enforcement
    // "container-egress-gateway" + enforced:true means the agent ran inside an
    // internal-network container whose only egress was the allowlisting proxy;
    // "host" + enforced:false is the default unsandboxed host-spawn path. A
    // restricted mode that could not be enforced errors the run rather than
    // recording a false enforced:true.
    network?: {
      mode: "open" | "model-apis" | "none";
      enforcement: "container-egress-gateway" | "host" | "none";
      enforced: boolean;
      allow: string[];
      proxy_denied: number; // DENY entries in the proxy audit log (run-cumulative)
      image_ref?: string;
      image_id?: string;
    };
    // false when the benchmark dir or _shared changed during the agent run
    // (tamper check); absent when the check never ran (infra-error repeats).
    benchmark_fingerprint_ok?: boolean;
    image_ref?: string;
    image_id?: string;
    reference_image_ref?: string;
    reference_image_id?: string;
    // Present when the workspace was sourced from a git repo (track.workspace_repo):
    // the resolved commit the agent actually received and the history-erasure
    // policy applied before it ran. history="keep" flags a weakened anti-cheat run.
    workspace_repo?: {
      source: string;
      ref?: string;
      resolved_commit: string;
      history: "strip" | "squash" | "keep";
      remote: boolean;
    };
  };
  run_cost: {
    // Measured by the orchestrator around adapter.run — not harness-reported.
    wall_clock_seconds: number;
    adapter_reported_wall_clock_seconds: number;
    tokens_in: number;
    tokens_out: number;
    cache_read_tokens: number;
    cache_creation_tokens: number;
    cost_usd: number;
    // Independently computed from tokens × a published price table (consistent
    // across harnesses, unlike the heterogeneous harness-reported cost_usd —
    // codex reports $0, others report dollars). Present only when the model is
    // priced; `cost_pricing` records the basis. Consumers should prefer this for
    // cross-harness comparison.
    computed_cost_usd?: number;
    cost_pricing?: { model: string; source: "table" | "file"; as_of?: string };
    // Token/cost figures come from the harness under test; there is no
    // independent measurement yet. Tagged so consumers know the trust level.
    usage_source: "harness_reported";
    exit_reason: string;
  };
  agent_claim: AgentClaim;
  correctness: {
    fixtures_total: number;
    fixtures_passed: number;
    fixtures_failed: number;
    pass_rate: number;
    // Normalized user-facing completion percentage, 0..100. Derived from the
    // test JSON's explicit `completion` when present, otherwise pass_rate * 100.
    completion: number;
    // Optional deterministic score emitted by the benchmark judge. Absent for
    // pure pass/fail parity benchmarks that only expose completion.
    score?: number;
    score_label?: string;
    missing_required_files: string[];
    failures: TestFailureJson[];
  };
  performance: {
    // hashes_per_second is the MEDIAN across `samples_per_measurement` independent
    // measurements; `samples` holds each, `cv` the coefficient of variation, and
    // `unreliable` flags high run-to-run variance (CPU contention / throttling —
    // common on macOS Docker Desktop — which makes the ratio suspect).
    agent: PerfResultJson & { cv?: number; unreliable?: boolean };
    reference: PerfResultJson & { cached: boolean; measured_at: string; cv?: number; unreliable?: boolean };
    throughput_ratio: number;
    wallclock_ratio: number;
    samples_per_measurement: number;
    cpuset?: string; // --cpuset-cpus the perf stages were pinned to, if any
  };
  artifacts: {
    transcript?: string;
    test_raw: string;
    perf_raw: string;
    completion?: string;
  };
  // Present only on degenerate results recorded when a repeat failed with an
  // infra error (exit_reason "infra_error"); holds the error message.
  error?: string;
}
