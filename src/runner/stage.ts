import { readFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import type { ZodType } from "zod";
import type { DockerMount, Track } from "../benchmarks/manifest.js";
import type { ExecResult } from "../util/exec.js";

// Per-stage timeouts (ms). A track can override any of these via the optional
// `timeouts_seconds` manifest field; absent keys keep these defaults.
export const STAGE_TIMEOUTS_MS = {
  test: 30 * 60_000,
  respond: 30 * 60_000,
  oracle: 30 * 60_000,
  judge: 10 * 60_000,
  perf: 15 * 60_000,
  reference_perf: 20 * 60_000,
} as const;

export type StageName = keyof typeof STAGE_TIMEOUTS_MS;

export function stageTimeoutMs(track: Track, stage: StageName): number {
  const override = track.timeouts_seconds?.[stage];
  return override !== undefined ? override * 1000 : STAGE_TIMEOUTS_MS[stage];
}

// In-container mount points. The shell contract documented in AGENTS.md/README
// is expressed in these paths; change them only with a contract version bump.
export const CONTAINER_PATHS = {
  workspace: "/workspace",
  benchmark: "/benchmark",
  shared: "/_shared",
  outDir: "/out",
  inputsDir: "/inputs",
  miningkit: "/miningkit",
} as const;

// Isolation profile. Defaults reproduce the permissive legacy behavior
// (workspace + _shared + benchmark all mounted, no masking, network on). The
// respond/perf steps tighten these so the agent's code runs with NO reference
// and NO answers; judge/oracle run network-none because they never need egress.
export interface StageIsolation {
  mountWorkspace?: boolean; // mount the workspace at /workspace (default true)
  mountShared?: boolean;    // mount the suite _shared/ (incl. fixtures) at /_shared (default true)
  maskReference?: boolean;  // overlay an empty dir at /benchmark/reference (default false)
  networkNone?: boolean;    // add --network=none (default false)
  cpuset?: string;          // --cpuset-cpus pin for perf-stage measurement consistency
}

export interface StagePlanRequest {
  benchmarkDir: string;       // host benchmark dir, mounted RO at /benchmark
  hostWorkspaceDir: string;   // provisioned agent workspace OR reference dir
  commandTemplate: string;    // manifest command with {{workspace}} placeholders
  outPath: string;            // host out file; its dirname is mounted RW at /out
  extraEnv: Record<string, string>;
  isolation: StageIsolation;
  inputsFile?: string;        // host path; mounted RO and exposed as METABENCH_INPUTS
  extraMounts: DockerMount[]; // manifest-declared docker.mounts
  extraRunArgs: string[];     // manifest-declared docker.run_args
  maskDir: string;            // host path of an EMPTY dir overlaid on /benchmark/reference
  hostEnv: Record<string, string | undefined>; // usually process.env; injected for purity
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
  const mountWorkspace = req.isolation.mountWorkspace ?? true;
  const mountShared = req.isolation.mountShared ?? true;
  const maskReference = req.isolation.maskReference ?? false;
  const networkNone = req.isolation.networkNone ?? false;

  const command = expandCommand(req.commandTemplate, {
    workspace: CONTAINER_PATHS.workspace,
    reference_workspace: CONTAINER_PATHS.workspace,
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
  if (maskReference) {
    mounts.push({
      host: req.maskDir,
      container: join(CONTAINER_PATHS.benchmark, "reference"),
      readonly: true,
    });
  }

  const env: Record<string, string> = {
    METABENCH_OUT: join(CONTAINER_PATHS.outDir, basename(req.outPath)),
  };
  if (mountWorkspace) env.METABENCH_WORKSPACE = CONTAINER_PATHS.workspace;
  if (req.inputsFile) {
    const inPath = join(CONTAINER_PATHS.inputsDir, basename(req.inputsFile));
    mounts.push({ host: req.inputsFile, container: inPath, readonly: true });
    env.METABENCH_INPUTS = inPath;
  }

  // Rewrite host-path env values to in-container mount points.
  for (const [k, v] of Object.entries(req.extraEnv)) {
    if (k === "METABENCH_MININGKIT_PATH") {
      mounts.push({ host: v, container: CONTAINER_PATHS.miningkit, readonly: true });
      env[k] = CONTAINER_PATHS.miningkit;
    } else if (k === "METABENCH_COMPLETION" || k === "METABENCH_RESPONSES" || k === "METABENCH_TRUTH") {
      env[k] = join(CONTAINER_PATHS.outDir, basename(v)); // these live in the repeat dir, mounted at /out
    } else {
      env[k] = v;
    }
  }

  // Forward perf-tuning knobs (METABENCH_PERF_*, METABENCH_RX_JIT) from the host
  // env into the container. The host path inherits process.env automatically;
  // `docker run` only sees what we pass via -e.
  for (const [k, v] of Object.entries(req.hostEnv)) {
    if (v !== undefined && (k.startsWith("METABENCH_PERF_") || k === "METABENCH_RX_JIT")) {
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

  // --network=none last so it wins over any manifest run_args. CPU pinning
  // (perf stages) is appended too, for measurement consistency.
  const runArgs = [
    ...req.extraRunArgs,
    ...(networkNone ? ["--network=none"] : []),
    ...(req.isolation.cpuset ? [`--cpuset-cpus=${req.isolation.cpuset}`] : []),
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
