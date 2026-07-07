import { readFile } from "node:fs/promises";
import { dirname, join, posix, resolve } from "node:path";
import { z } from "zod";
import {
  loadPrompt,
  type GitHubIssueFetcher,
  type LoadedPrompt,
} from "./prompt.js";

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

// OPTIONAL: source the agent's workspace from a git repo instead of (or layered
// under) a static workspace template. The runner clones it on the host BEFORE the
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
//                            is an allowlisting proxy (the harness profile's
//                            model/auth APIs + any `allow` hosts). Airtight: raw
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
  // Optional multi-stage target: which Dockerfile stage the benchmark (and the
  // composed agent) image is built from. A single image serves both the agent
  // (Room A, + CLI layer) and the judge (Room B).
  target: z.string().min(1).optional(),
});

// Optional per-stage timeout overrides (seconds). Absent keys keep the
// framework defaults in src/runner/stage.ts (STAGE_TIMEOUTS_MS).
const StageTimeoutsSchema = z
  .object({
    judge: z.number().positive(),
  })
  .partial();

// What the agent produces, and how much of its workspace crosses into grading.
const OutputSchema = z.object({
  // Files the agent produces that are copied into the isolated judge workspace and
  // graded. With includeWorkspace false (default) ONLY these files cross into
  // grading (strongest anti-cheat); the agent's completion contract must declare
  // exactly this set. With includeWorkspace true these are the required declared
  // outputs and may be empty.
  files: z.array(z.string().min(1)).default([]),
  // Copy the agent's FULL post-run workspace into the judge workspace (multi-file
  // solutions) instead of only `files`. The agent then controls the whole build
  // tree, which weakens the anti-cheat boundary — opt-in.
  includeWorkspace: z.boolean().default(false),
});

const DEFAULT_JUDGE_COMMAND = "judge/run.sh";

// The single grading step. It runs in the isolated judge container over the
// assembled workspace and builds/runs the agent's (untrusted) output AND grades it.
const JudgeSchema = z.object({
  // The grading command. Defaults to judge/run.sh, with the assembled workspace
  // exposed through $METABENCH_WORKSPACE (/workspace). The benchmark judge folder
  // is mounted at /benchmark (RO, and the working dir), the suite _shared/ at
  // /_shared, fixtures at $METABENCH_INPUTS, and test-result JSON at
  // $METABENCH_OUT. `{{workspace}}` is still substituted to /workspace for custom
  // commands that need it.
  command: z.string().min(1).default(DEFAULT_JUDGE_COMMAND),
  // Sandbox the judge container: default true adds --network=none (no egress).
  // Set false only when grading legitimately needs network.
  sandbox: z.boolean().default(true),
});

const BudgetsSchema = z.object({
  wall_clock_seconds: z.number().positive().optional(),
  tokens_in: z.number().int().positive().optional(),
  tokens_out: z.number().int().positive().optional(),
  cost_usd: z.number().positive().optional(),
});

export const BenchmarkManifestSchema = z
  .object({
    schema: z.literal("metabench/benchmark/v1"),
    suite: z.string().min(1),
    id: z.string().min(1),
    title: z.string().min(1),
    description: z.string().min(1).optional(),
    prompt: z.string().min(1).optional(),
    prompt_source: PromptSourceSchema.optional(),
    test_prompt_file: z.string().min(1).optional(),
    budgets: BudgetsSchema.default({}),
    language: z.string().min(1).optional(),
    // The agent's starting workspace. Define a static template dir, a git repo
    // (workspace_repo) to clone with history erased, or both (repo is the base,
    // template overlays on top). Static benchmarks default to "workspace".
    workspace_template: z.string().min(1).optional(),
    workspace_repo: WorkspaceRepoSchema.optional(),
    output: OutputSchema,
    judge: JudgeSchema.default({ command: DEFAULT_JUDGE_COMMAND, sandbox: true }),
    docker: DockerConfigSchema.optional(),
    network: NetworkPolicySchema.optional(),
    timeouts_seconds: StageTimeoutsSchema.optional(),
  })
  .refine((m) => !(m.prompt && m.prompt_source), {
    message: "manifest must not define both prompt and prompt_source",
  })
  .transform((m) => ({
    ...m,
    prompt: m.prompt_source ? undefined : (m.prompt ?? "prompt.md"),
    workspace_template: m.workspace_template ?? (m.workspace_repo ? undefined : "workspace"),
  }))
  .refine((m) => !!m.workspace_template || !!m.workspace_repo, {
    message: "manifest must define workspace_template, workspace_repo, or use the default workspace",
  })
  .refine((m) => m.output.includeWorkspace || m.output.files.length > 0, {
    message: "output must list at least one file, or set includeWorkspace: true",
    path: ["output"],
  });

export type BenchmarkManifest = z.infer<typeof BenchmarkManifestSchema>;
export type WorkspaceRepo = z.infer<typeof WorkspaceRepoSchema>;
export type PromptSource = z.infer<typeof PromptSourceSchema>;
export type DockerConfig = z.infer<typeof DockerConfigSchema>;
export type DockerMount = z.infer<typeof DockerMountSchema>;
export type NetworkPolicy = z.infer<typeof NetworkPolicySchema>;
export type NetworkMode = NetworkPolicy["mode"];

export interface Instruction {
  id: string;
  language?: string;
  enabled: true;
  workspace_template?: string;
  workspace_repo?: WorkspaceRepo;
  output: BenchmarkManifest["output"];
  judge: BenchmarkManifest["judge"];
  timeouts_seconds?: BenchmarkManifest["timeouts_seconds"];
}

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
    ...(manifest.prompt ? { promptFile: manifest.prompt } : {}),
    ...(manifest.prompt_source ? { promptSource: manifest.prompt_source } : {}),
    ...(options.fetchIssue ? { fetchIssue: options.fetchIssue } : {}),
    ...(options.env ? { env: options.env } : {}),
  });
  const promptPath = manifest.prompt ? join(dir, manifest.prompt) : undefined;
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
  const instruction: Instruction = {
    id: manifest.language ?? manifest.id,
    language: manifest.language,
    enabled: true,
    workspace_template: manifest.workspace_template,
    workspace_repo: manifest.workspace_repo,
    output: manifest.output,
    judge: manifest.judge,
    timeouts_seconds: manifest.timeouts_seconds,
  };
  if (instructionId && instructionId !== instruction.id && instructionId !== manifest.id) {
    throw new Error(`Instruction "${instructionId}" not found. Available: ${instruction.id}`);
  }
  return instruction;
}

export function resolveDockerConfig(
  manifest: BenchmarkManifest,
  _instruction: Instruction,
): DockerConfig {
  return manifest.docker ?? { ...DEFAULT_DOCKER_CONFIG, run_args: [], mounts: [] };
}

// Resolve the agent-phase network policy. "open" means unrestricted egress, not host
// execution; non-trusted harnesses are still containerized by the orchestrator.
export function resolveNetworkPolicy(
  manifest: BenchmarkManifest,
  _instruction: Instruction,
): ResolvedNetworkPolicy {
  const p = manifest.network;
  return {
    mode: p?.mode ?? "open",
    allow: p?.allow ?? [],
    deny: p?.deny ?? [],
    sandbox: p?.sandbox ?? false,
  };
}
