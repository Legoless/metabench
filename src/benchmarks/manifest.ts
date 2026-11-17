import { readFile } from "node:fs/promises";
import { basename, dirname, join, posix, resolve } from "node:path";
import { z } from "zod";
import {
  loadPrompt,
  type GitHubIssueFetcher,
  type LoadedPrompt,
} from "./prompt.js";

const WINDOWS_DRIVE_PATH_RE = /^[A-Za-z]:[\\/]/;

// Additional Docker build contexts may point at a sibling directory (the shared
// image recipe lives outside the task). They stay relative so a checkout builds
// the same way on another machine. They are not benchmark content paths.
export function normalizeBuildContextPath(path: string): string {
  if (
    path.includes("\0") ||
    path.includes("\\") ||
    WINDOWS_DRIVE_PATH_RE.test(path) ||
    posix.isAbsolute(path)
  ) {
    throw new Error(`docker.build_contexts path must be relative: ${path}`);
  }
  const normalized = posix.normalize(path);
  if (normalized === "" || posix.isAbsolute(normalized)) {
    throw new Error(`docker.build_contexts path must be relative: ${path}`);
  }
  return normalized;
}

export function resolveDockerBuildContexts(
  benchmarkDir: string,
  contexts: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!contexts || Object.keys(contexts).length === 0) return undefined;
  return Object.fromEntries(
    Object.entries(contexts).map(([name, rel]) => [name, resolve(benchmarkDir, rel)]),
  );
}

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

const BenchmarkRelativePathSchema = z.string().min(1).transform((path, ctx) => {
  try {
    return normalizeBenchmarkRelativePath(path);
  } catch (err) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: (err as Error).message,
    });
    return z.NEVER;
  }
});

const FilesystemWorkspaceSchema = z.object({
  type: z.literal("filesystem").default("filesystem"),
  path: BenchmarkRelativePathSchema.default("workspace"),
});

// OPTIONAL: source the agent's workspace from a git repo. The runner clones it
// on the host BEFORE the agent runs, materializes `ref`, and erases history per
// `history` so the agent gets full code access but cannot mine prior commits for
// the answer.
const GitWorkspaceSchema = z.object({
  type: z.literal("git"),
  // Git URL (https://, git://, ssh://, or scp-like git@host:path) or a local path.
  // A relative local path resolves against the benchmark directory.
  source: z.string().min(1),
  // Branch, tag, or commit to materialize. Pin a commit or tag for
  // reproducibility; omitting it uses the source's default-branch HEAD (which can
  // move between runs).
  ref: z
    .string()
    .min(1)
    .refine((ref) => !ref.startsWith("-"), "workspace.ref must not start with '-'")
    .optional(),
  // How prior git history is erased before the agent sees the workspace:
  //   "strip"  (default) — remove .git entirely; the agent gets files only.
  //   "squash"           — re-init a fresh repo with a single commit (git stays
  //                        usable, but prior commits/remotes/tags are gone).
  //   "keep"             — leave full history intact (escape hatch; defeats the
  //                        anti-cheat guarantee, warned loudly and flagged in
  //                        results as execution.workspace_repo.history="keep").
  history: z.enum(["strip", "squash", "keep"]).default("strip"),
});

const WorkspaceSchema = z
  .preprocess((value) => {
    if (value && typeof value === "object" && !Array.isArray(value) && !("type" in value)) {
      return { type: "filesystem", ...(value as Record<string, unknown>) };
    }
    return value;
  }, z.discriminatedUnion("type", [FilesystemWorkspaceSchema, GitWorkspaceSchema]))
  .default({ type: "filesystem", path: "workspace" });

// OPTIONAL per-benchmark agent-phase network policy. Controls what the HARNESS
// (the agent CLI) may reach while it solves — distinct from Dockerized grading
// stages, which enforce their own isolation independently.
//   "open"                 — unrestricted egress. Real harnesses still run in a
//                            filesystem-isolated container; trusted adapters may
//                            remain host-side because they do not execute agents.
//   "model-apis" (default) — the agent runs INSIDE a container whose only egress
//                            is an allowlisting proxy (the harness profile's
//                            model/auth APIs + any `allow` hosts). Raw sockets /
//                            unset-env / hard-coded IPs cannot bypass it, but the
//                            allowlist checks only the CONNECT hostname (no TLS
//                            SNI binding), so other sites sharing an allowlisted
//                            host's CDN front can be reachable.
//   "none"                 — same restricted container, with no default hosts.
//                            Blocks the model API too unless `allow` adds it, so
//                            it is primarily for offline / local-model harnesses.
// `allow` adds extra hosts (exact or "*.example.com"); `deny` subtracts (wins).
const NetworkPolicySchema = z.object({
  mode: z.enum(["open", "model-apis", "none"]).default("model-apis"),
  allow: z.array(z.string().min(1)).default([]),
  deny: z.array(z.string().min(1)).default([]),
}).strict();

const PromptSourceSchema = z.object({
  type: z.literal("github_issue"),
  url: z.string().url(),
  snapshot_file: BenchmarkRelativePathSchema.optional(),
});

const DockerMountSchema = z.object({
  host: z.string().min(1),       // host path; relative resolved against the benchmark dir
  container: z.string().min(1),  // absolute in-container path
  readonly: z.boolean().default(false),
});

const DockerRunArgSchema = z.string().refine(
  (arg) =>
    !/^--(?:rm|name|detach|cidfile|restart)(?:=.*)?$/.test(arg) &&
    !/^-[ditP]*d[ditP]*(?:=.*)?$/.test(arg),
  "docker.run_args must not override Metabench container lifecycle or identity (--rm, --name, --detach/-d, --cidfile, --restart)",
);

const DockerConfigSchema = z.object({
  dockerfile: BenchmarkRelativePathSchema.default("Dockerfile"), // relative to the benchmark dir
  // Explicit tag; else derived. Metabench builds, tags, and (under --cleanup
  // full) force-removes it, so it must stay in Metabench's own namespace rather
  // than clobber an existing image such as node:22-slim.
  image: z
    .string()
    .min(1)
    .refine((image) => image.startsWith("metabench-"), "docker.image must start with 'metabench-'")
    .optional(),
  build_args: z.record(z.string(), z.string()).optional(),
  // Named BuildKit contexts (--build-context name=dir), relative to the benchmark
  // directory. A task Dockerfile can COPY --from=name without a published base image.
  build_contexts: z
    .record(
      z.string(),
      z.string().min(1).transform((path, ctx) => {
        try {
          return normalizeBuildContextPath(path);
        } catch (err) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, message: (err as Error).message });
          return z.NEVER;
        }
      }),
    )
    .optional()
    .superRefine((contexts, ctx) => {
      if (!contexts) return;
      for (const name of Object.keys(contexts)) {
        if (!/^[A-Za-z][A-Za-z0-9_.-]*$/.test(name)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `docker.build_contexts name must be a Docker context name: ${name}`,
          });
        }
      }
    }),
  // Optional build-time dependency warmup. Metabench mounts the filesystem
  // workspace read-only at /workspace and runs this command from there in a
  // cached layer on top of the benchmark image. It must be idempotent: on a
  // non-root host it runs once for the root judge's HOME and again with
  // HOME=/tmp for the agent, which runs as the host uid.
  prepare: z
    .string()
    .trim()
    .min(1)
    .refine((command) => !/[\r\n]/.test(command), "docker.prepare must be a single-line command")
    .optional(),
  run_args: z.array(DockerRunArgSchema).default([]),   // extra `docker run` flags (e.g. --cpus=1)
  mounts: z.array(DockerMountSchema).default([]),       // EXTRA mounts beyond the implicit ones
  // Optional multi-stage target: which Dockerfile stage the benchmark (and the
  // composed agent) image is built from. A single image serves both the agent
  // (Room A, + CLI layer) and the judge (Room B).
  target: z.string().min(1).optional(),
});

// What the agent produces, and how much of its workspace crosses into grading.
const OutputSchema = z.object({
  // Files the agent produces that are copied into the isolated judge workspace and
  // graded. With includeWorkspace false (default) ONLY these files cross into
  // grading (strongest anti-cheat); the agent's completion contract must declare
  // exactly this set. With includeWorkspace true these are the required declared
  // outputs and may be empty.
  files: z.array(BenchmarkRelativePathSchema).default([]),
  // Copy the agent's FULL post-run workspace into the judge workspace (multi-file
  // solutions) instead of only `files`. The agent then controls the whole build
  // tree, which weakens the anti-cheat boundary — opt-in.
  includeWorkspace: z.boolean().default(false),
});

const DEFAULT_JUDGE_COMMAND = "judge/run.sh";

// Node timers overflow above 2^31-1ms and fire almost immediately. Manifest
// timeouts are seconds, so reject values that cannot be represented safely.
export const MAX_TIMEOUT_MS = 2_147_483_647;
export const MAX_TIMEOUT_SECONDS = Math.floor(MAX_TIMEOUT_MS / 1000);
const TimeoutSecondsSchema = z.number().positive().max(MAX_TIMEOUT_SECONDS);

const AgentSchema = z.object({
  // Agent-phase timeout in seconds. Absent keeps the framework default in
  // src/runner/stage.ts (STAGE_TIMEOUTS_MS.agent).
  timeout: TimeoutSecondsSchema.optional(),
});

// The single grading step. It runs in the isolated judge container over the
// assembled workspace and builds/runs the agent's (untrusted) output AND grades it.
const JudgeSchema = z.object({
  // The grading command. Defaults to judge/run.sh, with the assembled workspace
  // exposed through $METABENCH_WORKSPACE (/workspace). The benchmark judge folder
  // is mounted at /benchmark (RO, and the working dir), the suite _shared/ at
  // /_shared, fixtures at $METABENCH_INPUTS, and test-result JSON at
  // $METABENCH_OUT. `{{workspace}}` is still substituted to /workspace for custom
  // commands that need it. A custom command may wrap the grading steps (extra
  // setup, env, staging) but MUST still invoke judge/run.sh — validation rejects
  // any judge.command that does not.
  command: z.string().min(1).default(DEFAULT_JUDGE_COMMAND),
  // Sandbox the judge container: default true adds --network=none (no egress).
  // Set false only when grading legitimately needs network.
  sandbox: z.boolean().default(true),
  // Grading-stage timeout in seconds. Absent keeps the framework default in
  // src/runner/stage.ts (STAGE_TIMEOUTS_MS.judge).
  timeout: TimeoutSecondsSchema.optional(),
});

// Cloud fleets map this onto a VM size. "heavy" is for judges that compile
// (Swift, Go) or otherwise need more RAM and disk than a short script task.
export const MachineClassSchema = z.enum(["standard", "heavy"]);
export type MachineClass = z.infer<typeof MachineClassSchema>;

const ResourcesSchema = z.object({
  class: MachineClassSchema.default("standard"),
});

export const BenchmarkManifestSchema = z
  .object({
    suite: z.string().min(1),
    id: z.string().min(1),
    title: z.string().min(1),
    description: z.string().min(1).optional(),
    prompt: BenchmarkRelativePathSchema.optional(),
    prompt_source: PromptSourceSchema.optional(),
    language: z.string().min(1).optional(),
    // The agent's starting workspace. Defaults to the "workspace" directory next
    // to benchmark.json; set type="git" to clone a repo instead.
    workspace: WorkspaceSchema,
    workspace_template: z.never().optional(),
    workspace_repo: z.never().optional(),
    output: OutputSchema,
    agent: AgentSchema.optional(),
    judge: JudgeSchema.default({ command: DEFAULT_JUDGE_COMMAND, sandbox: true }),
    docker: DockerConfigSchema.optional(),
    network: NetworkPolicySchema.optional(),
    resources: ResourcesSchema.optional(),
  })
  .refine((m) => !(m.prompt && m.prompt_source), {
    message: "manifest must not define both prompt and prompt_source",
  })
  .refine((m) => !m.docker?.prepare || m.workspace.type === "filesystem", {
    message: "docker.prepare requires a filesystem workspace",
    path: ["docker", "prepare"],
  })
  .transform((m) => ({
    ...m,
    prompt: m.prompt_source ? undefined : (m.prompt ?? "prompt.md"),
  }))
  .refine((m) => m.output.includeWorkspace || m.output.files.length > 0, {
    message: "output must list at least one file, or set includeWorkspace: true",
    path: ["output"],
  });

export type BenchmarkManifest = z.infer<typeof BenchmarkManifestSchema>;
export type Workspace = z.infer<typeof WorkspaceSchema>;
export type GitWorkspace = z.infer<typeof GitWorkspaceSchema>;
export type PromptSource = z.infer<typeof PromptSourceSchema>;
export type DockerConfig = z.infer<typeof DockerConfigSchema>;
export type DockerMount = z.infer<typeof DockerMountSchema>;
export type NetworkPolicy = z.infer<typeof NetworkPolicySchema>;
export type NetworkMode = NetworkPolicy["mode"];

export interface Instruction {
  id: string;
  language?: string;
  enabled: true;
  workspace: Workspace;
  output: BenchmarkManifest["output"];
  agent?: BenchmarkManifest["agent"];
  judge: BenchmarkManifest["judge"];
}

export const DEFAULT_DOCKER_CONFIG: DockerConfig = {
  dockerfile: "Dockerfile",
  run_args: [],
  mounts: [],
};

// Resolved policy with all defaults filled — what the orchestrator and adapters consume.
export interface ResolvedNetworkPolicy {
  mode: NetworkMode;
  allow: string[];
  deny: string[];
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
  // `suite` is optional in the JSON: when omitted it defaults to the parent
  // directory name (the `<suite>/<task>/` layout), injected before validation so
  // the schema keeps it a required non-empty string for every consumer.
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && (parsed as { suite?: unknown }).suite === undefined) {
    (parsed as { suite?: string }).suite = basename(dirname(dirname(absPath)));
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
    workspace: manifest.workspace,
    output: manifest.output,
    agent: manifest.agent,
    judge: manifest.judge,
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

// Resolve the agent-phase network policy. The restricted default prevents agents
// from directly fetching public benchmark fixtures while preserving model/auth API
// access. "open" is an explicit escape hatch, not host execution.
export function resolveNetworkPolicy(
  manifest: BenchmarkManifest,
  _instruction: Instruction,
): ResolvedNetworkPolicy {
  const p = manifest.network;
  return {
    mode: p?.mode ?? "model-apis",
    allow: p?.allow ?? [],
    deny: p?.deny ?? [],
  };
}
