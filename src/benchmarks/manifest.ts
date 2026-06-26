import { readFile } from "node:fs/promises";
import { dirname, join, posix, resolve } from "node:path";
import { z } from "zod";
import {
  loadPrompt,
  type GitHubIssueFetcher,
  type LoadedPrompt,
} from "./prompt.js";

const ReferenceSchema = z.object({
  // Legacy measurement fields are accepted for old manifests but ignored by the
  // runner.
  perf_command: z.string().min(1).optional(),
  perf_cache_ttl_seconds: z.number().int().positive().optional(),
  // OPTIONAL reference-as-oracle: when set, correctness is graded against the
  // reference's output over SEEDED, per-run-random inputs (computed by this
  // command in the reference image at judge time) instead of committed
  // expected_hex. Omitting it keeps the fixtures-compare path unchanged.
  oracle_command: z.string().min(1).optional(),
});

const WINDOWS_DRIVE_PATH_RE = /^[A-Za-z]:[\\/]/;

export function normalizeBenchmarkRelativePath(path: string): string {
  if (path.includes("\0") || path.includes("\\") || WINDOWS_DRIVE_PATH_RE.test(path)) {
    throw new Error(`path must be relative and inside the benchmark: ${path}`);
  }
  if (posix.isAbsolute(path)) {
    throw new Error(`path must be relative and inside the benchmark: ${path}`);
  }
  if (path.split("/").includes("..")) {
    throw new Error(`path must not contain '..' segments: ${path}`);
  }
  const normalized = posix.normalize(path);
  if (normalized === "." || normalized.startsWith("../")) {
    throw new Error(`path must be relative and inside the benchmark: ${path}`);
  }
  return normalized;
}

const BenchmarkRelativePathSchema = z.string().min(1).refine(
  (path) => {
    try {
      normalizeBenchmarkRelativePath(path);
      return true;
    } catch {
      return false;
    }
  },
  { message: "path must be relative and inside the benchmark; absolute paths and '..' segments are not allowed" },
);

// OPTIONAL: source the agent's workspace from a git repo instead of (or layered
// under) a static workspace_template. The runner clones it on the host BEFORE the
// agent runs, materializes `ref`, and erases history per `history` so the agent
// gets full code access but cannot mine prior commits for the answer. The repo is
// the BASE layer; workspace_template (when also set) is copied ON TOP (overlay
// wins on conflict), so a benchmark can drop task files / a failing test over a
// real codebase.
const WorkspaceRepoSchema = z.object({
  // Git URL (https://, git://, ssh://, or scp-like git@host:path) or a local path.
  // A relative local path resolves against the benchmark directory.
  source: z.string().min(1),
  // Branch, tag, or commit to materialize. Pin a commit or tag for
  // reproducibility; omitting it uses the source's default-branch HEAD (which can
  // move between runs).
  ref: z.string().min(1).optional(),
  // How prior git history is erased before the agent sees the workspace:
  //   "strip"  (default) — remove .git entirely; the agent gets files only.
  //   "squash"           — re-init a fresh repo with a single commit (git stays
  //                        usable, but prior commits/remotes/tags are gone).
  //   "keep"             — leave full history intact (escape hatch; defeats the
  //                        anti-cheat guarantee, warned loudly and flagged in
  //                        results as execution.workspace_repo.history="keep").
  history: z.enum(["strip", "squash", "keep"]).default("strip"),
});

// OPTIONAL per-benchmark agent-phase network policy. Controls what the HARNESS
// (the agent CLI) may reach while it solves — distinct from Dockerized grading
// stages, which enforce their own isolation independently.
//   "open"       (default) — unrestricted egress. Real harnesses still run in a
//                            filesystem-isolated container; trusted adapters may
//                            remain host-side because they do not execute agents.
//   "model-apis"           — the agent runs INSIDE a container whose only egress
//                            is an allowlisting proxy (model/auth APIs + package
//                            registries + any `allow` hosts). Airtight: raw
//                            sockets / unset-env / hard-coded IPs cannot escape.
//   "none"                 — same airtight container, but an EMPTY allowlist (no
//                            egress at all). Blocks the model API too, so it is
//                            for offline / local-model harnesses only.
// `allow` adds extra hosts (exact or "*.example.com"); `deny` subtracts (wins).
// `sandbox` is a legacy explicit filesystem-isolation flag. Real harnesses are
// containerized regardless; the flag remains provenance for old manifests and
// trusted-adapter/manual use.
const NetworkPolicySchema = z.object({
  mode: z.enum(["open", "model-apis", "none"]).default("open"),
  allow: z.array(z.string().min(1)).default([]),
  deny: z.array(z.string().min(1)).default([]),
  sandbox: z.boolean().default(false),
});

const PromptSourceSchema = z.object({
  type: z.literal("github_issue"),
  url: z.string().url(),
  snapshot_file: z.string().min(1).optional(),
});

const DockerMountSchema = z.object({
  host: z.string().min(1),       // host path; relative resolved against the benchmark dir
  container: z.string().min(1),  // absolute in-container path
  readonly: z.boolean().default(false),
});

const DockerConfigSchema = z.object({
  enabled: z.boolean().default(true).refine((enabled) => enabled, {
    message: "docker.enabled=false is no longer supported; benchmark stages always run in Docker",
  }),
  dockerfile: z.string().min(1).default("Dockerfile"), // relative to the benchmark dir
  image: z.string().min(1).optional(),                 // explicit tag; else derived
  build_args: z.record(z.string()).optional(),
  run_args: z.array(z.string()).default([]),           // extra `docker run` flags (e.g. --cpus=1)
  mounts: z.array(DockerMountSchema).default([]),       // EXTRA mounts beyond the implicit ones
  // Multi-stage targets: the agent's code runs in `target`; the reference (which
  // may legitimately contain the answer) is built into `reference_target`, a
  // distinct image the agent's code never runs in. When unset, a single image
  // serves both (use only for benchmarks that do NOT bake the reference).
  target: z.string().min(1).optional(),
  reference_target: z.string().min(1).optional(),
});

// Optional per-stage timeout overrides (seconds). Absent keys keep the
// framework defaults in src/runner/stage.ts (STAGE_TIMEOUTS_MS).
const StageTimeoutsSchema = z
  .object({
    test: z.number().positive(),
    respond: z.number().positive(),
    judge: z.number().positive(),
    oracle: z.number().positive(),
  })
  .partial();

const InstructionSchema = z
  .object({
    id: z.string().min(1),
    language: z.string().min(1),
    enabled: z.boolean().default(true),
    // The agent's starting workspace. Define a static template dir, a git repo
    // (workspace_repo) to clone with history erased, or both (repo is the base,
    // template overlays on top). At least one is required — enforced by .refine().
    workspace_template: z.string().min(1).optional(),
    workspace_repo: WorkspaceRepoSchema.optional(),
    expectedOutputs: z.array(z.string().min(1)).min(1),
    // Legacy manifests used `runCommand` for a combined stage. It remains in the
    // schema only so validation errors can point directly at the migration site.
    // Active benchmarks must use the isolated pair: `respond_command` runs the
    // agent's code in a sandbox and emits raw outputs; `judge_command` compares
    // those outputs to trusted fixtures.
    runCommand: z.string().min(1).optional(),
    respond_command: z.string().min(1).optional(),
    judge_command: z.string().min(1).optional(),
    // Benchmark-relative files or directories that contain trusted answers and
    // must be overlaid with an empty mask during respond. Local fixtures get a
    // generated inputs-only overlay automatically; use this for other answer
    // files such as expected paths or reference artifacts.
    answer_masks: z.array(BenchmarkRelativePathSchema).default([]),
    // Legacy perf_command is accepted for old manifests but ignored.
    perf_command: z.string().min(1).optional(),
    reference: ReferenceSchema.default({}),
    docker: DockerConfigSchema.optional(),
    network: NetworkPolicySchema.optional(),
    timeouts_seconds: StageTimeoutsSchema.optional(),
  })
  .refine((t) => !!t.workspace_template || !!t.workspace_repo, {
    message: "instruction must define workspace_template, workspace_repo, or both",
  })
  .superRefine((t, ctx) => {
    if (t.runCommand) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["runCommand"],
        message: "runCommand is no longer supported; use respond_command and judge_command",
      });
    }
    if (!t.respond_command || !t.judge_command) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["respond_command"],
        message: "instruction must define both respond_command and judge_command",
      });
    }
  });

const BudgetsSchema = z.object({
  wall_clock_seconds: z.number().positive().default(1800),
  tokens_in: z.number().int().positive().optional(),
  tokens_out: z.number().int().positive().optional(),
  cost_usd: z.number().positive().optional(),
});

export const BenchmarkManifestSchema = z
  .object({
    schema: z.literal("metabench/benchmark/v1"),
    suite: z.string().min(1),
    task: z.string().min(1),
    title: z.string().min(1),
    prompt_file: z.string().min(1).optional(),
    prompt_source: PromptSourceSchema.optional(),
    test_prompt_file: z.string().min(1).optional(),
    budgets: BudgetsSchema.default({ wall_clock_seconds: 1800 }),
    instructions: z.array(InstructionSchema).min(1),
    docker: DockerConfigSchema.optional(),
    network: NetworkPolicySchema.optional(),
  })
  .refine((m) => !!m.prompt_file !== !!m.prompt_source, {
    message: "manifest must define exactly one of prompt_file or prompt_source",
  });

export type BenchmarkManifest = z.infer<typeof BenchmarkManifestSchema>;
export type Instruction = z.infer<typeof InstructionSchema>;
export type WorkspaceRepo = z.infer<typeof WorkspaceRepoSchema>;
export type PromptSource = z.infer<typeof PromptSourceSchema>;
export type DockerConfig = z.infer<typeof DockerConfigSchema>;
export type DockerMount = z.infer<typeof DockerMountSchema>;
export type NetworkPolicy = z.infer<typeof NetworkPolicySchema>;
export type NetworkMode = NetworkPolicy["mode"];

export const DEFAULT_DOCKER_CONFIG: DockerConfig = {
  enabled: true,
  dockerfile: "Dockerfile",
  run_args: [],
  mounts: [],
};

// Resolved policy with all defaults filled — what the orchestrator and adapters
// consume (the raw NetworkPolicy fields are optional at the field site so an instruction
// can fall back to the manifest level, mirroring resolveDockerConfig).
export interface ResolvedNetworkPolicy {
  mode: NetworkMode;
  allow: string[];
  deny: string[];
  sandbox: boolean; // containerize the agent (filesystem isolation), even when mode "open"
}

export interface LoadedManifest {
  manifest: BenchmarkManifest;
  dir: string;
  manifestPath: string;
  promptPath?: string;
  prompt: string;
  promptArtifact: LoadedPrompt;
}

export interface LoadManifestOptions {
  fetchIssue?: GitHubIssueFetcher;
  env?: NodeJS.ProcessEnv;
}

export async function loadManifest(
  manifestPath: string,
  options: LoadManifestOptions = {},
): Promise<LoadedManifest> {
  const absPath = resolve(manifestPath);
  const raw = await readFile(absPath, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Failed to parse JSON at ${absPath}: ${(err as Error).message}`);
  }
  const result = BenchmarkManifestSchema.safeParse(parsed);
  if (!result.success) {
    const issues = result.error.issues
      .map((i) => `  - ${i.path.join(".") || "<root>"}: ${i.message}`)
      .join("\n");
    throw new Error(`Invalid benchmark manifest at ${absPath}:\n${issues}`);
  }
  const manifest = result.data;
  const dir = dirname(absPath);
  const promptArtifact = await loadPrompt({
    dir,
    ...(manifest.prompt_file ? { promptFile: manifest.prompt_file } : {}),
    ...(manifest.prompt_source ? { promptSource: manifest.prompt_source } : {}),
    ...(options.fetchIssue ? { fetchIssue: options.fetchIssue } : {}),
    ...(options.env ? { env: options.env } : {}),
  });
  const promptPath = manifest.prompt_file ? join(dir, manifest.prompt_file) : undefined;
  return {
    manifest,
    dir,
    manifestPath: absPath,
    ...(promptPath ? { promptPath } : {}),
    prompt: promptArtifact.text,
    promptArtifact,
  };
}

export function findInstruction(manifest: BenchmarkManifest, instructionId?: string): Instruction {
  const enabled = manifest.instructions.filter((instruction) => instruction.enabled);
  if (enabled.length === 0) {
    throw new Error(`No enabled instructions in benchmark ${manifest.suite}/${manifest.task}`);
  }
  if (!instructionId) return enabled[0]!;
  const instruction = enabled.find((i) => i.id === instructionId);
  if (!instruction) {
    const ids = enabled.map((i) => i.id).join(", ");
    throw new Error(`Instruction "${instructionId}" not found. Available: ${ids}`);
  }
  return instruction;
}

export function resolveDockerConfig(
  manifest: BenchmarkManifest,
  instruction: Instruction,
): DockerConfig {
  const cfg = instruction.docker ?? manifest.docker;
  return cfg ?? { ...DEFAULT_DOCKER_CONFIG, run_args: [], mounts: [] };
}

// Resolve the agent-phase network policy: instruction wins over manifest
// (mirrors resolveDockerConfig). "open" means unrestricted egress, not host
// execution; non-trusted harnesses are still containerized by the orchestrator.
export function resolveNetworkPolicy(
  manifest: BenchmarkManifest,
  instruction: Instruction,
): ResolvedNetworkPolicy {
  const p = instruction.network ?? manifest.network;
  return {
    mode: p?.mode ?? "open",
    allow: p?.allow ?? [],
    deny: p?.deny ?? [],
    sandbox: p?.sandbox ?? false,
  };
}
