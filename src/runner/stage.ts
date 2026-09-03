import { readFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import type { ZodType } from "zod";
import {
  MAX_TIMEOUT_MS,
  type DockerMount,
  type Instruction,
} from "../benchmarks/manifest.js";
import type { ExecResult } from "../util/exec.js";

// Per-stage timeouts (ms). A benchmark can override them via the optional
// `agent.timeout` and `judge.timeout` manifest fields.
export const STAGE_TIMEOUTS_MS = {
  // The single judge stage builds/runs the agent's output AND grades it, so it
  // carries the whole grading budget.
  judge: 30 * 60_000,
  // The agent phase (the harness CLI solving the task).
  agent: 30 * 60_000,
} as const;

export type StageName = keyof typeof STAGE_TIMEOUTS_MS;

export function stageTimeoutMs(instruction: Instruction, stage: StageName): number {
  const override =
    stage === "agent" ? instruction.agent?.timeout : instruction.judge?.timeout;
  const timeoutMs = override !== undefined ? override * 1000 : STAGE_TIMEOUTS_MS[stage];
  if (timeoutMs > MAX_TIMEOUT_MS) {
    throw new Error(`${stage}.timeout exceeds the supported maximum of ${MAX_TIMEOUT_MS}ms`);
  }
  return timeoutMs;
}

// The agent phase deadline. Without one a hung harness CLI freezes a matrix run
// forever. On expiry the container is killed and every adapter records
// `agent_error`, so the timed-out workspace is still graded and the repeat stays
// in the same denominator for every harness. (Routing it to `infra_error`
// instead would be defensible — a stuck agent and a stuck API call are
// indistinguishable — but it must not be done for some adapters and not others,
// which is what used to happen: 5 of 6 threw and only codex returned.)
export function agentTimeoutMs(
  instruction: Instruction,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const raw = env.METABENCH_AGENT_TIMEOUT_MS?.trim();
  if (raw) {
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed <= 0 || parsed > MAX_TIMEOUT_MS) {
      throw new Error(
        `METABENCH_AGENT_TIMEOUT_MS must be a finite number greater than 0 and at most ${MAX_TIMEOUT_MS}ms`,
      );
    }
    return parsed;
  }
  return stageTimeoutMs(instruction, "agent");
}

// Opt-in: grade every repeat twice and require an identical verdict, proving the
// judge is a pure function of the agent's output plus the committed fixtures.
// Off by default because it doubles grading cost. Set by `run --verify-judge`.
export function verifyJudgeDeterminism(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.METABENCH_VERIFY_JUDGE === "1";
}

// In-container mount points. The shell contract documented in AGENTS.md/README
// is expressed in these paths; change them only with a contract version bump.
export const CONTAINER_PATHS = {
  workspace: "/workspace",
  benchmark: "/benchmark",
  shared: "/_shared",
  outDir: "/out",
  inputsDir: "/inputs",
} as const;

// Isolation profile. The grading stage runs in Room B (benchmark image, no CLI)
// over the assembled grading workspace and the judge folder. The agent CLI never
// runs here, but the agent's CODE does — judge.command builds and executes the
// agent's output — so answer masking IS needed: `inputsFile` must already be an
// answers-stripped copy (see src/runner/answers.ts), never the committed
// fixtures. networkNone keeps grading offline.
export interface StageIsolation {
  mountWorkspace?: boolean; // mount the workspace at /workspace (default false)
  workspaceInImage?: boolean; // /workspace already exists in the image; expose env without a host mount
  mountShared?: boolean;    // mount the suite _shared/ (incl. fixtures) at /_shared (default true)
  networkNone?: boolean;    // add --network=none (default false)
}

export interface StagePlanRequest {
  benchmarkDir: string;       // host benchmark dir, mounted RO at /benchmark (judge folder)
  hostWorkspaceDir: string;   // assembled grading workspace (scaffolding + agent outputs)
  commandTemplate: string;    // manifest command; {{workspace}} placeholders are supported for custom commands
  outPath: string;            // host out file; its dirname is mounted RW at /out
  extraEnv: Record<string, string>;
  isolation: StageIsolation;
  // Host path, mounted RO and exposed as METABENCH_INPUTS. MUST be answers-free:
  // agent-authored code runs in this container and can read it.
  inputsFile?: string;
  extraMounts: DockerMount[]; // manifest-declared docker.mounts
  extraRunArgs: string[];     // manifest-declared docker.run_args
}

export interface StagePlan {
  command: string;
  mounts: DockerMount[];
  env: Record<string, string>;
  runArgs: string[];
  workdir: string;
}

// Pure composition of a docker stage: mounts, env, and run flags. Keeping this
// side-effect free is what makes the isolation invariants unit-testable —
// docker/exec never run here.
export function planStage(req: StagePlanRequest): StagePlan {
  const mountWorkspace = req.isolation.mountWorkspace ?? false;
  const mountShared = req.isolation.mountShared ?? true;
  const networkNone = req.isolation.networkNone ?? false;

  const command = expandCommand(req.commandTemplate, {
    workspace: CONTAINER_PATHS.workspace,
  });

  const mounts: DockerMount[] = [
    { host: req.benchmarkDir, container: CONTAINER_PATHS.benchmark, readonly: true },
    { host: dirname(req.outPath), container: CONTAINER_PATHS.outDir, readonly: false },
  ];
  if (mountWorkspace) {
    mounts.unshift({ host: req.hostWorkspaceDir, container: CONTAINER_PATHS.workspace, readonly: false });
  }
  if (mountShared) {
    mounts.push({
      host: join(dirname(req.benchmarkDir), "_shared"),
      container: CONTAINER_PATHS.shared,
      readonly: true,
    });
  }

  const env: Record<string, string> = {
    METABENCH_OUT: join(CONTAINER_PATHS.outDir, basename(req.outPath)),
  };
  if (mountWorkspace || req.isolation.workspaceInImage) env.METABENCH_WORKSPACE = CONTAINER_PATHS.workspace;
  if (req.inputsFile) {
    const inPath = join(CONTAINER_PATHS.inputsDir, basename(req.inputsFile));
    mounts.push({ host: req.inputsFile, container: inPath, readonly: true });
    env.METABENCH_INPUTS = inPath;
  }

  // Rewrite host-path env values to in-container mount points.
  for (const [k, v] of Object.entries(req.extraEnv)) {
    if (k === "METABENCH_COMPLETION" || k === "METABENCH_RESPONSES") {
      env[k] = join(CONTAINER_PATHS.outDir, basename(v)); // these live in the repeat dir, mounted at /out
    } else {
      env[k] = v;
    }
  }

  // Manifest-declared extra mounts (resolve relative host paths against the benchmark dir).
  for (const m of req.extraMounts) {
    mounts.push({
      host: m.host.startsWith("/") ? m.host : resolve(req.benchmarkDir, m.host),
      container: m.container,
      readonly: m.readonly,
    });
  }

  // --network=none last so it wins over any manifest run_args.
  const runArgs = [
    ...req.extraRunArgs,
    ...(networkNone ? ["--network=none"] : []),
  ];

  return { command, mounts, env, runArgs, workdir: CONTAINER_PATHS.benchmark };
}

export function expandCommand(template: string, vars: Record<string, string>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (_, k) => {
    const v = vars[k];
    if (v === undefined) throw new Error(`Unknown command variable: {{${k}}}`);
    return v;
  });
}

// Thrown when a stage violates the shell contract (non-zero exit or timeout).
// Stages that execute the agent's code catch this and score zero; trusted
// stages let it propagate as an infra error.
export class StageError extends Error {
  constructor(
    readonly label: string,
    readonly exec: ExecResult,
    message: string,
  ) {
    super(message);
    this.name = "StageError";
  }
}

// Enforce the documented shell contract: exit code 0 = ran cleanly; non-zero
// (or a timeout kill) = the stage did not run cleanly, regardless of whatever
// JSON it may have left behind.
export function assertStageExit(label: string, exec: ExecResult): void {
  if (exec.timedOut) {
    throw new StageError(
      label,
      exec,
      `${label} stage timed out after ${(exec.wallClockMs / 1000).toFixed(0)}s.${tailLogs(exec)}`,
    );
  }
  if (exec.exitCode !== 0) {
    const exit = exec.exitCode === null ? `signal ${exec.signal ?? "unknown"}` : `exit code ${exec.exitCode}`;
    throw new StageError(
      label,
      exec,
      `${label} stage failed with ${exit} (shell contract: 0 = ran cleanly).${tailLogs(exec)}`,
    );
  }
}

function tailLogs(exec: ExecResult, limit = 4000): string {
  const tail = (s: string): string => (s.length > limit ? `... (truncated)\n${s.slice(-limit)}` : s);
  return `\nstdout:\n${tail(exec.stdout)}\nstderr:\n${tail(exec.stderr)}`;
}

export async function parseOutput<T>(
  outPath: string,
  exec: ExecResult,
  schema: ZodType<T, any, any>,
  label: string,
): Promise<T> {
  let raw: string;
  try {
    raw = await readFile(outPath, "utf8");
  } catch {
    throw new Error(
      `${label} runner did not write ${outPath}.\nstdout:\n${exec.stdout}\nstderr:\n${exec.stderr}`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `${label} runner produced invalid JSON at ${outPath}: ${(err as Error).message}\nraw:\n${raw}`,
    );
  }
  const result = schema.safeParse(parsed);
  if (!result.success) {
    throw new Error(
      `${label} runner JSON did not match schema at ${outPath}: ${JSON.stringify(result.error, null, 2)}`,
    );
  }
  return result.data;
}
