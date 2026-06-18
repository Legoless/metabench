import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { exec, type ExecResult } from "../util/exec.js";
import type { DockerMount } from "../benchmarks/manifest.js";

export interface DockerImageIdentity {
  ref: string; // tag actually used, e.g. metabench-mining-randomx:latest
  id: string;  // `docker image inspect --format {{.Id}}` => sha256:...
}

export interface DockerRunRequest {
  benchmarkDir: string;                 // exec cwd for the docker client (build context root)
  command: string;                      // shell command to run INSIDE the container (already expanded with /workspace)
  mounts: DockerMount[];                // fully-resolved bind mounts (host abs -> container abs)
  env: Record<string, string>;          // in-container env (METABENCH_OUT, METABENCH_WORKSPACE, ...)
  workdir?: string;                     // container cwd (default /benchmark)
  runArgs?: string[];                   // extra `docker run` flags from manifest
  timeoutMs?: number;
}

// Memoize built images per process so the toolchain is identical across the
// agent test/perf and the reference (fairness), and so build time is paid once.
const builtImages = new Map<string, DockerImageIdentity>();

export async function ensureDockerAvailable(): Promise<void> {
  const res = await exec("docker", ["version"], { timeoutMs: 30_000 });
  if (res.exitCode !== 0) {
    throw new Error("Docker is required for this benchmark; pass --no-docker to run on the host.");
  }
}

export async function buildImage(
  benchmarkDir: string,
  dockerfile: string, // relative to benchmarkDir
  ref: string,        // resolved tag
  buildArgs?: Record<string, string>,
  target?: string,    // multi-stage --target (e.g. "agent" vs "reference")
): Promise<DockerImageIdentity> {
  const key = `${benchmarkDir}|${dockerfile}|${ref}|${JSON.stringify(buildArgs ?? {})}|${target ?? ""}`;
  const cached = builtImages.get(key);
  if (cached) return cached;

  const argv = [
    "build",
    "-f",
    join(benchmarkDir, dockerfile),
    "-t",
    ref,
    ...(target ? ["--target", target] : []),
    ...Object.entries(buildArgs ?? {}).flatMap(([k, v]) => ["--build-arg", `${k}=${v}`]),
    benchmarkDir,
  ];
  const built = await exec("docker", argv, { cwd: benchmarkDir, timeoutMs: 30 * 60 * 1000 });
  if (built.exitCode !== 0) {
    throw new Error(
      `docker build failed for ${ref} (exit ${built.exitCode}).\nstdout:\n${built.stdout}\nstderr:\n${built.stderr}`,
    );
  }

  const inspect = await exec(
    "docker",
    ["image", "inspect", "--format", "{{.Id}}", ref],
    { timeoutMs: 60_000 },
  );
  if (inspect.exitCode !== 0) {
    throw new Error(
      `docker image inspect failed for ${ref} (exit ${inspect.exitCode}).\nstderr:\n${inspect.stderr}`,
    );
  }
  const identity: DockerImageIdentity = { ref, id: inspect.stdout.trim() };
  builtImages.set(key, identity);
  return identity;
}

// Resolve an operator-supplied image ref (e.g. METABENCH_*_HARNESS_IMAGE) to its
// identity, pulling it once if it is not present locally. Used for harness images
// the operator provides instead of the in-repo Dockerfile.
export async function resolveExternalImage(ref: string): Promise<DockerImageIdentity> {
  const inspectFmt = ["image", "inspect", "--format", "{{.Id}}", ref];
  let inspect = await exec("docker", inspectFmt, { timeoutMs: 60_000 });
  if (inspect.exitCode !== 0) {
    const pull = await exec("docker", ["pull", ref], { timeoutMs: 30 * 60 * 1000 });
    if (pull.exitCode !== 0) {
      throw new Error(`docker pull failed for ${ref} (exit ${pull.exitCode}).\n${pull.stderr || pull.stdout}`);
    }
    inspect = await exec("docker", inspectFmt, { timeoutMs: 60_000 });
    if (inspect.exitCode !== 0) {
      throw new Error(`docker image inspect failed for ${ref} (exit ${inspect.exitCode}).\n${inspect.stderr}`);
    }
  }
  return { ref, id: inspect.stdout.trim() };
}

export async function runInContainer(
  req: DockerRunRequest,
  image: DockerImageIdentity,
): Promise<ExecResult> {
  // Unique name so a timed-out stage can be reaped: the timeout SIGKILLs only
  // the docker CLI client, and --rm cleanup is daemon-side — it never fires for
  // a container whose process keeps running.
  const name = `metabench-${randomBytes(6).toString("hex")}`;
  const argv = [
    "run",
    "--rm",
    "--name",
    name,
    ...req.mounts.flatMap((m) => ["-v", `${m.host}:${m.container}${m.readonly ? ":ro" : ""}`]),
    ...Object.entries(req.env).flatMap(([k, v]) => ["-e", `${k}=${v}`]),
    ...(req.workdir ? ["-w", req.workdir] : []),
    ...(req.runArgs ?? []),
    image.ref,
    "/bin/sh",
    "-c",
    req.command,
  ];
  const result = await exec("docker", argv, { cwd: req.benchmarkDir, timeoutMs: req.timeoutMs });
  if (result.timedOut) {
    // Best-effort reap; the container may have already exited and auto-removed.
    await exec("docker", ["rm", "-f", name], { timeoutMs: 60_000 });
  }
  return result;
}
