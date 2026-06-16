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

// Provenance of plugins/MCP servers loaded into a harness (e.g. the
// claude-code-ruflo variant). Recorded so a plugin-augmented run is
// distinguishable from a bare one, with the resolved versions it actually ran.
export interface HarnessPluginProvenance {
  // Isolated CLAUDE_CONFIG_DIR the plugins were installed into (host config
  // untouched). The whole `plugins` block is present only when plugin work was
  // configured and completed; within it, config_dir is always set.
  config_dir: string;
  // Marketplaces added (as reported by `claude plugin marketplace list --json`).
  marketplaces: { name?: string; source?: string }[];
  // Plugins installed and their resolved versions (`claude plugin list --json`).
  installed: { id: string; version?: string; enabled?: boolean }[];
  // MCP server names registered into the isolated config (user scope).
  mcp_servers: string[];
  // Standalone skills copied into the isolated config's skills/ dir (name + resolved source).
  skills: { name: string; source: string }[];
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
  harness: { name: string; version: string; model?: string; plugins?: HarnessPluginProvenance };
  // How this run actually executed — consumers must not compare sandboxed and
  // host-mode scores as if they were equivalent.
  execution: {
    docker_enabled: boolean;
    // respond/judge split active AND docker on; the isolation guarantee is docker-only.
    isolated: boolean;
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
    missing_required_files: string[];
    failures: TestFailureJson[];
  };
  performance: {
    agent: PerfResultJson;
    reference: PerfResultJson & { cached: boolean; measured_at: string };
    throughput_ratio: number;
    wallclock_ratio: number;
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
