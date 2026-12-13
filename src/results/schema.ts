import { createHash } from "node:crypto";
import { z } from "zod";
import type { PromptSourceMetadata } from "../benchmarks/prompt.js";
import { REDACTED, isSensitiveName } from "../adapters/secrets.js";

export const TestResultSchema = z.object({
  // The judge's sole required signal: correctness as a 0.0–1.0 fraction
  // (1.0 = perfect, 0.0 = total failure). `score` is a benchmark-defined
  // deterministic number, reported only by benchmarks where a scalar score is
  // meaningful.
  completion: z.number().finite().min(0).max(1),
  score: z.number().finite().optional(),
  duration: z.number().nonnegative().default(0),
  // Set by the orchestrator (not benchmark scripts) when grading was skipped
  // or failed before producing valid judge output.
  skipped_reason: z.string().optional(),
  // Optional flat per-benchmark breakdown (e.g. sub-scores); primitives only.
  details: z.record(z.string(), z.union([z.number().finite(), z.string(), z.boolean()])).optional(),
}).strict();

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
export const HARNESS_EXTENSION_PROVENANCE_SCHEMA = "metabench/harness-extensions/v2" as const;

const Sha256Schema = z.string().regex(/^[a-f0-9]{64}$/);
export const HARNESS_EFFORT_LEVELS = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"] as const;
export const HarnessExecutionSettingsSchema = z.object({
  effort: z.enum([...HARNESS_EFFORT_LEVELS, "not_applicable"]),
  ultracode: z.boolean().optional(),
}).strict();
export type HarnessExecutionSettings = z.infer<typeof HarnessExecutionSettingsSchema>;
export type HarnessEffort = HarnessExecutionSettings["effort"];
export const HarnessPluginProvenanceSchema = z.object({
  // Version the nested extension shape independently from run/result records.
  schema: z.literal(HARNESS_EXTENSION_PROVENANCE_SCHEMA),
  // Marketplaces added (claude-code: from `plugin marketplace list --json`;
  // codex: the configured sources). Local staged content carries a digest so
  // sanitized paths with the same basename remain distinguishable.
  marketplaces: z.array(z.object({
    name: z.string().optional(),
    source: z.string().optional(),
    content_sha256: Sha256Schema.optional(),
  }).strict()),
  // Plugins installed and their resolved versions (`plugin list --json`).
  installed: z.array(z.object({
    id: z.string(),
    version: z.string().optional(),
    enabled: z.boolean().optional(),
  }).strict()),
  // MCP server names registered into the isolated config.
  mcp_servers: z.array(z.string()),
  // Standalone skills copied into the isolated config. Source host paths are
  // intentionally omitted from persisted provenance.
  skills: z.array(z.object({
    name: z.string(),
    content_sha256: Sha256Schema,
  }).strict()),
  // Harness config applied for the run, without retaining values that may be
  // secret. Keys are sorted; the digest covers a canonical, recursively
  // key-sorted JSON representation so equivalent objects hash identically.
  config_keys: z.array(z.string()).optional(),
  config_sha256: Sha256Schema.optional(),
  // Only explicit, allowlisted settings. An omitted feature has unknown status.
  settings: z.object({
    effort: z.enum(HARNESS_EFFORT_LEVELS).optional(),
    ultracode: z.boolean().optional(),
  }).strict().optional(),
}).strict();

export type HarnessPluginProvenance = z.infer<typeof HarnessPluginProvenanceSchema>;

export function harnessConfigProvenance(
  config: Record<string, unknown> | undefined,
): Pick<HarnessPluginProvenance, "config_keys" | "config_sha256"> {
  const configKeys = Object.keys(config ?? {}).sort();
  if (configKeys.length === 0) return {};
  const canonical = JSON.stringify(canonicalProvenanceConfig(config));
  return {
    config_keys: configKeys,
    config_sha256: createHash("sha256").update(canonical).digest("hex"),
  };
}

function canonicalProvenanceConfig(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalProvenanceConfig);
  if (typeof value !== "object" || value === null) return value;
  const record = value as Record<string, unknown>;
  return Object.fromEntries(
    Object.keys(record)
      .sort()
      .map((key) => [
        key,
        isSensitiveName(key) ? REDACTED : canonicalProvenanceConfig(record[key]),
      ]),
  );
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

const ModelUsageSchema = z.object({
  model: z.string().min(1),
  tokens_in: z.number().finite().nonnegative(),
  tokens_out: z.number().finite().nonnegative(),
  cache_read_tokens: z.number().finite().nonnegative(),
  cache_creation_tokens: z.number().finite().nonnegative(),
  cost_usd: z.number().finite().nonnegative().optional(),
});

// Canonical token/cost payload. Custom harnesses write this shape to
// $METABENCH_RUN; built-in adapters produce the same fields from their CLI
// streams. The final run.json adds timing, status, and run metadata around it.
// cost_usd is optional here: a harness that knows tokens but has no
// machine-readable dollar figure omits it, and the run records the dollar cost
// as unavailable — not as a real zero.
// usage_complete:false retains diagnostic counters when a custom harness can
// only capture part of the run, excluding them from token and cost statistics.
export const RunMetricsSchema = z.object({
  tokens_in: z.number().finite().nonnegative(),
  tokens_out: z.number().finite().nonnegative(),
  cache_read_tokens: z.number().finite().nonnegative(),
  cache_creation_tokens: z.number().finite().nonnegative(),
  cost_usd: z.number().finite().nonnegative().optional(),
  models: z.array(ModelUsageSchema).optional(),
  usage_complete: z.boolean().optional(),
});

// The persisted run_cost always carries the canonical numeric cost_usd (zero
// placeholder + cost_usd_available:false when the harness had no figure), so
// the run.json contract keeps it required.
export const RunCostSchema = RunMetricsSchema.extend({
  cost_usd: z.number().finite().nonnegative(),
  wall_clock_seconds: z.number().finite().nonnegative(),
  adapter_reported_wall_clock_seconds: z.number().finite().nonnegative(),
  cost_usd_available: z.boolean().optional(),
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
    // The CLI the harness runs (a profile resolves to its type, custom bundles
    // are "custom"); absent in historical artifacts and for trusted adapters.
    type?: string;
    version: string;
    model?: string;
    // Set when the harness CLI did not recognize the pinned model id and fell back
    // to default metadata (codex) — a strong signal the run may be degraded.
    model_unrecognized?: boolean;
    plugins?: HarnessPluginProvenance;
    // Required for newly executed runs; absent in historical artifacts.
    settings?: HarnessExecutionSettings;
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
    // Absent means true for backward compatibility. False means the numeric
    // zero is only a canonical placeholder, not a reported or computed price.
    cost_usd_available?: boolean;
    // Absent means true for backward compatibility. False keeps partial/raw
    // counters for diagnostics but excludes them from token and pricing stats.
    usage_complete?: boolean;
    // Per-model breakdown when the harness attributed usage to the models it
    // invoked (claude-code subagents, opencode multi-model steps, custom usage
    // files). The flat totals above stay authoritative; consumers fall back to
    // them + harness.model when this is absent.
    models?: ModelUsageBreakdown[];
    // Cross-harness comparable cost (tokens × a published price table) is NOT
    // persisted — it is derived at read time (the viewer/CLI price the raw
    // tokens against the active table). Persisted results stay raw.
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
    duration?: number;
    skipped_reason?: string;
    details?: Record<string, number | string | boolean>;
    missing_required_files: string[];
  };
  artifacts: {
    transcript?: string;
    // Redacted harness session journals, subagent transcripts, and tool-output
    // sidecars archived from the isolated harness home before cleanup.
    sessions?: string;
    judge: string;
    completion?: string;
    prompt_snapshot?: string;
    // Copies of the declared output.files that existed after the agent run.
    outputs?: string;
    // The judge container's /workspace, including files the judge built.
    judge_workspace?: string;
  };
  // Present only on degenerate results recorded when a repeat failed with an
  // infra error (exit_reason "infra_error"); holds the error message.
  error?: string;
}

// Persisted harness-run record. It owns all host/run provenance; judge.json is
// deliberately only the judge container's TestResultSchema output. Consumers
// join the sibling pair into RunResult at read time.
export type RunArtifact = Omit<RunResult, "schema" | "correctness"> & {
  schema: "metabench/run/v1";
  missing_required_files: string[];
};
