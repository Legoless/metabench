import { z } from "zod";
import type { PromptSourceMetadata } from "../benchmarks/prompt.js";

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

export type TestResultJson = z.infer<typeof TestResultSchema>;
export type TestFailureJson = z.infer<typeof TestFailureSchema>;

export interface AgentClaim {
  contract_present: boolean;
  contract_valid: boolean;
  success: boolean;
  error?: string;
  errors: string[];
  outputs: string[];
  runCommand?: string;
  files_unverified: string[];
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
    instruction: string;
    manifest_sha: string;
    // Composite fingerprint of the whole benchmark dir —
    // unlike manifest_sha it changes when the Dockerfile, scripts, workspace
    // template, judge scripts, or fixtures change. When the workspace is sourced from
    // a git repo (workspace_repo), the resolved commit is folded in too, so a
    // moving upstream HEAD changes content_sha (see execution.workspace_repo).
    content_sha: string;
    // Prompt provenance without the prompt body. Includes the prompt digest so
    // issue-backed prompts and local prompt files are distinguishable in reports.
    prompt_source?: PromptSourceMetadata;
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
  // How this run actually executed — consumers must not compare runs with
  // different isolation/network guarantees as if they were equivalent.
  execution: {
    docker_enabled: boolean;
    // respond/judge split active AND docker on; the isolation guarantee is docker-only.
    isolated: boolean;
    // The agent CLI ran inside a container (filesystem isolation — only /workspace
    // mounted, so it could not read benchmark fixtures). True for real harnesses;
    // false only for trusted adapters that do not run agents.
    harness_sandboxed?: boolean;
    // Agent-phase network policy as ENFORCED (not merely declared). enforcement
    // "container-egress-gateway" + enforced:true means the agent ran inside an
    // internal-network container whose only egress was the allowlisting proxy;
    // "container" + enforced:true means open egress inside a filesystem-isolated
    // harness container; "host" applies only to trusted adapters that do not
    // execute untrusted agent code. A restricted mode that could not be enforced
    // errors the run rather than recording a false enforced:true.
    network?: {
      mode: "open" | "model-apis" | "none";
      enforcement: "container-egress-gateway" | "container" | "host" | "none";
      enforced: boolean;
      allow: string[];
      proxy_denied: number; // DENY entries in the proxy audit log (run-cumulative)
      image_ref?: string;
      image_id?: string;
    };
    // false when the benchmark dir changed during the agent run
    // (tamper check); absent when the check never ran (infra-error repeats).
    benchmark_fingerprint_ok?: boolean;
    image_ref?: string;
    image_id?: string;
    reference_image_ref?: string;
    reference_image_id?: string;
    // Present when the workspace was sourced from a git repo (instruction.workspace_repo):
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
  artifacts: {
    transcript?: string;
    test_raw: string;
    completion?: string;
    prompt_snapshot?: string;
  };
  // Present only on degenerate results recorded when a repeat failed with an
  // infra error (exit_reason "infra_error"); holds the error message.
  error?: string;
}
