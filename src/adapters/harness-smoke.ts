import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureDockerAvailable } from "../runner/docker.js";
import { ensureComposedAgentImage } from "./harness-images.js";
import { launchHarness, waitForLaunchExit } from "./launch.js";
import { customHarnessEnv, customHarnessSecretValues, planCustomInvocation } from "./custom.js";
import { SecretRegistry } from "./secrets.js";
import { resolveProfilePath, type LoadedUserHarness } from "./user-harness.js";
import { requireEffort } from "./effort.js";
import { HarnessExecutionSettingsSchema } from "../results/schema.js";

// The prompt sent during a smoke test: a trivial "hello" that asks the harness to
// launch, respond briefly, and stop — enough to prove the composed image builds
// and the CLI actually runs, without running a benchmark.
export const HARNESS_SMOKE_PROMPT =
  "Metabench harness smoke test. Reply with a one-line greeting and then stop. " +
  "You do not need to read or modify any files.";

const DEFAULT_SMOKE_BASE_IMAGE = "debian:bookworm-slim";

// The base image the smoke composed image is built on. There is no benchmark in a
// smoke test, so a generic apt-based base stands in for a real benchmark's
// agent-stage image (a custom Dockerfile already has to build FROM an arbitrary
// benchmark base, so it must not assume a specific one). Overridable for parity
// with a real benchmark base.
export function resolveSmokeBaseImage(env: NodeJS.ProcessEnv = process.env): string {
  return env.METABENCH_HARNESS_SMOKE_BASE?.trim() || DEFAULT_SMOKE_BASE_IMAGE;
}

function smokeTimeoutMs(env: NodeJS.ProcessEnv): number {
  const v = Number(env.METABENCH_HARNESS_SMOKE_TIMEOUT_MS);
  return Number.isFinite(v) && v > 0 ? v : 180_000;
}

export interface SmokeResult {
  ok: boolean;
  detail: string;
}

// Build the custom harness into a composed image and run its command once with a
// hello prompt, confirming the bundle produces a launchable agent. Requires Docker
// (and, for a harness that calls an LLM, the harness auth env). Passes iff the
// process exits 0 within the timeout. Never throws — failures are returned as
// { ok: false } so `harness validate` can report them as issues.
export async function smokeTestCustomHarness(
  profile: LoadedUserHarness,
  env: NodeJS.ProcessEnv = process.env,
): Promise<SmokeResult> {
  const manifest = profile.manifest;
  if (manifest.type !== "custom" || !manifest.command) {
    return { ok: false, detail: "not a custom harness (no command)" };
  }
  try {
    requireEffort(manifest.effort, HarnessExecutionSettingsSchema.shape.effort.options, manifest.name);
  } catch {
    return { ok: false, detail: "Missing or invalid effort setting for the custom harness." };
  }

  try {
    await ensureDockerAvailable();
  } catch {
    return { ok: false, detail: "Docker is required for the hello check but is not available" };
  }

  const baseRef = resolveSmokeBaseImage(env);
  const secrets = new SecretRegistry();
  let workspaceDir: string | undefined;
  try {
    const image = await ensureComposedAgentImage(profile.manifest.name, { ref: baseRef, id: baseRef }, env, "smoke");
    workspaceDir = await mkdtemp(join(tmpdir(), "metabench-smoke-ws-"));

    const { bin, args, promptInArgv } = planCustomInvocation(manifest.command, HARNESS_SMOKE_PROMPT);
    const envFile = manifest.envFile
      ? resolveProfilePath(profile.profileDir, manifest.envFile, env)
      : undefined;
    const secretEnv = await customHarnessEnv(envFile, manifest.authEnv, env);
    secrets.addMany(customHarnessSecretValues(secretEnv, manifest.authEnv));

    const handle = await launchHarness({
      bin,
      args,
      env: { FORCE_COLOR: "0", NO_COLOR: "1" },
      ...(Object.keys(secretEnv).length ? { secretEnv } : {}),
      workspaceDir,
      network: { mode: "container" },
      image,
    });

    if (!promptInArgv) handle.stdin.write(HARNESS_SMOKE_PROMPT);
    handle.stdin.end();

    let stderr = "";
    handle.stdout.on("data", () => {});
    handle.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });

    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      handle.kill("SIGTERM");
      setTimeout(() => {
        try {
          handle.kill("SIGKILL");
        } catch {
          /* already dead */
        }
      }, 5000);
    }, smokeTimeoutMs(env));

    const launchExit = await waitForLaunchExit(handle).finally(() => clearTimeout(timeout));
    const exitCode = launchExit.code;
    if (launchExit.spawnError) {
      stderr += `\nspawn error: ${launchExit.spawnError.message}\n`;
    }

    if (timedOut) {
      return { ok: false, detail: `harness did not finish the hello within the smoke timeout` };
    }
    if (exitCode === 0) {
      return { ok: true, detail: `built ${image.ref} and the harness launched and exited cleanly` };
    }
    const tail = secrets.redact(stderr).trim().slice(-600);
    return {
      ok: false,
      detail: `harness exited ${exitCode ?? "abnormally"} during the hello${tail ? `; stderr tail: ${tail}` : ""}`,
    };
  } catch (err) {
    return { ok: false, detail: secrets.redact(err instanceof Error ? err.message : String(err)) };
  } finally {
    if (workspaceDir) await rm(workspaceDir, { recursive: true, force: true }).catch(() => {});
  }
}
