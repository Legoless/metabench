import { z } from "zod";
import type { PromptSourceMetadata } from "../benchmarks/prompt.js";

export const TestResultSchema = z.object({
  // The judge's sole required signal: correctness as a 0.0–1.0 fraction
  // (1.0 = perfect, 0.0 = total failure). `score` is a benchmark-defined
  // deterministic number, reported only by benchmarks where a scalar score is
  // meaningful.
  completion: z.number().finite().min(0).max(1),
  score: z.number().finite().optional(),
  score_label: z.string().min(1).optional(),
  duration: z.number().nonnegative().default(0),
  // Set by the orchestrator (not benchmark scripts) when grading was skipped:
  // invalid completion contract, missing required files, tamper-check failure,
  // or an agent-stage (respond/test) contract violation.
  skipped_reason: z.string().optional(),
});

export type TestResultJson = z.infer<typeof TestResultSchema>;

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

// Usage attributed to one model the harness invoked. cost_usd is present only
// when the harness reported a per-model dollar figure.
export interface ModelUsageBreakdown {
  model: string;
  tokens_in: number;
  tokens_out: number;
  cache_read_tokens: number;
  cache_creation_tokens: number;
  cost_usd?: number;
}

// The persisted run.json artifact — the harness-run cost record, one per
// repeat, the same shape as RunResult["run_cost"]. Validated on read so the
// report join and infra-error recovery never ingest a corrupt block.
export const RunArtifactSchema = z.object({
  wall_clock_seconds: z.number().finite().nonnegative(),
  adapter_reported_wall_clock_seconds: z.number().finite().nonnegative(),
  tokens_in: z.number().finite().nonnegative(),
  tokens_out: z.number().finite().nonnegative(),
  cache_read_tokens: z.number().finite().nonnegative(),
  cache_creation_tokens: z.number().finite().nonnegative(),
  cost_usd: z.number().finite().nonnegative(),
  models: z
    .array(
      z.object({
        model: z.string().min(1),
        tokens_in: z.number().finite().nonnegative(),
        tokens_out: z.number().finite().nonnegative(),
        cache_read_tokens: z.number().finite().nonnegative(),
        cache_creation_tokens: z.number().finite().nonnegative(),
        cost_usd: z.number().finite().nonnegative().optional(),
      }),
    )
    .optional(),
  usage_source: z.enum(["harness_reported", "run_report"]),
  run_report_error: z.string().optional(),
  exit_reason: z.string(),
});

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
    // a git workspace, the resolved commit is folded in too, so a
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
    // Benchmark stages ran in Docker; the isolation guarantee is docker-only.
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
    // Present when the workspace was sourced from a git repo:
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
    // Per-model breakdown when the harness attributed usage to the models it
    // invoked (claude-code subagents, opencode multi-model steps, custom usage
    // files). The flat totals above stay authoritative; consumers fall back to
    // them + harness.model when this is absent.
    models?: ModelUsageBreakdown[];
    // Cross-harness comparable cost (tokens × a published price table) is NOT
    // persisted — it is derived at read time (the viewer/CLI price the raw
    // tokens against the active table). Persisted results stay raw.
    // Token/cost figures come from the harness under test; there is no
    // independent measurement yet. Tagged so consumers know the trust level:
    // "harness_reported" was parsed from the CLI's own machine-readable stream;
    // "run_report" came from the $METABENCH_RUN_REPORT file a custom harness
    // wrote inside the agent container (agent-writable — weaker trust).
    usage_source: "harness_reported" | "run_report";
    // A $METABENCH_RUN_REPORT report existed but was rejected (bad JSON / contract
    // violation / not a regular file); the token/cost figures stayed zero.
    run_report_error?: string;
    exit_reason: string;
  };
  agent_claim: AgentClaim;
  correctness: {
    // Correctness as a 0.0–1.0 fraction, taken from the judge's `completion`.
    // The sole correctness signal a benchmark emits.
    completion: number;
    // Optional deterministic score emitted by the benchmark judge. Absent for
    // pure pass/fail benchmarks that only expose completion.
    score?: number;
    score_label?: string;
    missing_required_files: string[];
  };
  artifacts: {
    transcript?: string;
    test_raw: string;
    completion?: string;
    prompt_snapshot?: string;
    // The harness-run cost record (run.json — the run_cost block), written
    // right after the agent run and joined with this result at report time.
    // Present on infra-error repeats too when the agent ran before the crash;
    // absent only when the repeat died before the agent finished.
    run?: string;
  };
  // Present only on degenerate results recorded when a repeat failed with an
  // infra error (exit_reason "infra_error"); holds the error message.
  error?: string;
}
