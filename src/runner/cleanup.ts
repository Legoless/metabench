// Post-run Docker cleanup policy, selected with `metabench run --cleanup <mode>`
// (env METABENCH_CLEANUP). "container" (default) removes every per-run container
// and scratch image but keeps the cached benchmark/agent images; "full" also
// removes the images built this process; "none" keeps per-run containers and
// images for debugging. Runaway containers from timeouts are still stopped and
// live infrastructure (the egress gateway) is always torn down — leaving those
// running is a leak, not a debugging aid.
export type CleanupMode = "none" | "container" | "full";

const MODES = new Set<string>(["none", "container", "full"]);

export function cleanupMode(env: NodeJS.ProcessEnv = process.env): CleanupMode {
  const raw = env.METABENCH_CLEANUP?.trim();
  if (!raw) return "container";
  if (MODES.has(raw)) return raw as CleanupMode;
  throw new Error(`invalid cleanup mode "${raw}" (expected none, container, or full)`);
}

// Deep seams (docker run, harness launch, judge grading) call this mid-run,
// after containers exist — it must never throw on a malformed env value or it
// would leak the very artifacts cleanup exists to remove. `metabench run`
// validates the mode strictly up front; everywhere else an invalid value falls
// back to the default policy.
function cleanupModeOrDefault(env: NodeJS.ProcessEnv): CleanupMode {
  try {
    return cleanupMode(env);
  } catch {
    return "container";
  }
}

// cleanup=none persists containers whose recorded config (docker inspect)
// includes the auth env forwarded to the harness — warn once wherever the mode
// is honored (run, harness validate smoke runs, ...), not just in `run`.
let warnedKeepContainers = false;

export function keepContainers(env: NodeJS.ProcessEnv = process.env): boolean {
  const keep = cleanupModeOrDefault(env) === "none";
  if (keep && !warnedKeepContainers) {
    warnedKeepContainers = true;
    process.stderr.write(
      "[metabench] WARNING: cleanup=none keeps per-run containers; a kept agent " +
        "container's recorded config includes any auth env forwarded to the harness " +
        "(visible via `docker inspect`). Local debugging only.\n",
    );
  }
  return keep;
}

// Every image buildImage tags this process, in build order. --cleanup full
// removes them once the whole run (or matrix) is done — combos share the
// benchmark image, so per-combo removal would break later runs. Composed agent
// images build FROM the benchmark image, so removal walks newest-first to
// delete children before their base.
const trackedImageRefs: string[] = [];

export function trackImageForCleanup(ref: string): void {
  if (!trackedImageRefs.includes(ref)) trackedImageRefs.push(ref);
}

export async function removeTrackedImages(remove: (ref: string) => Promise<void>): Promise<void> {
  const refs = trackedImageRefs.splice(0).reverse();
  const errors: unknown[] = [];
  for (const ref of refs) {
    try {
      await remove(ref);
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, "tracked image cleanup failed");
}
