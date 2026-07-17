import { createHash, randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exec, type ExecResult } from "../util/exec.js";
import type { DockerMount } from "../benchmarks/manifest.js";
import { keepContainers, trackImageForCleanup } from "./cleanup.js";

export interface DockerImageIdentity {
  ref: string; // tag actually used, e.g. metabench-mining-randomx:latest
  id: string;  // `docker image inspect --format {{.Id}}` => sha256:...
}

export interface DockerRunRequest {
  benchmarkDir: string;                 // exec cwd for the docker client (build context root)
  command: string;                      // shell command to run INSIDE the container
  mounts: DockerMount[];                // fully-resolved bind mounts (host abs -> container abs)
  env: Record<string, string>;          // in-container env (METABENCH_OUT, METABENCH_WORKSPACE, ...)
  workdir?: string;                     // container cwd (default /benchmark)
  runArgs?: string[];                   // extra `docker run` flags from manifest
  timeoutMs?: number;
}

// Memoize built images per process so the toolchain is identical across grading
// stages and build time is paid once.
const builtImages = new Map<string, DockerImageIdentity>();

// Docker tag safety; suite/task/harness names are usually already lowercase
// slugs, so this is defensive. Shared so the benchmark and agent image names are
// sanitized identically.
export function sanitizeDockerTag(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9._:/-]/g, "-");
}

// Reduce one name (a harness or benchmark slug) to a Docker-safe repository
// component: lowercase, every run of non-alphanumerics collapsed to a single
// `-`, and no leading/trailing separator. This guarantees a valid reference even
// for unusual-but-valid harness profile names like `codex-2.` or `myharness_`
// (Docker rejects separator runs and boundary separators).
export function slugifyImageComponent(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

// The benchmark image tag: the manifest's explicit `docker.image` override when
// set, else the role-derived metabench-benchmark-<benchmark>. This one answer-free
// image is the agent image's base AND the container grading (the judge) runs in;
// one per benchmark, shared across every harness in a matrix.
export function benchmarkImageTag(imageOverride: string | undefined, benchmarkSlug: string): string {
  return sanitizeDockerTag(imageOverride ?? `metabench-benchmark-${slugifyImageComponent(benchmarkSlug)}:latest`);
}

// The composed agent image tag: metabench-agent-<harness>-<benchmark>, one per
// harness per benchmark. Components are slugified so an arbitrary harness profile
// name cannot produce an invalid Docker reference.
export function agentImageTag(harness: string, benchmarkSlug: string): string {
  return sanitizeDockerTag(
    `metabench-agent-${slugifyImageComponent(harness)}-${slugifyImageComponent(benchmarkSlug)}:latest`,
  );
}

export function ephemeralImageTag(prefix: string, id = randomBytes(6).toString("hex")): string {
  return sanitizeDockerTag(`metabench-${prefix}-${id}:latest`);
}

export async function ensureDockerAvailable(): Promise<void> {
  const res = await exec("docker", ["version"], { timeoutMs: 30_000 });
  if (res.exitCode !== 0) {
    throw new Error("Docker is required for benchmark execution.");
  }
}

export async function buildImage(
  benchmarkDir: string,
  dockerfile: string, // relative to benchmarkDir
  ref: string,        // resolved tag
  buildArgs?: Record<string, string>,
  target?: string,    // multi-stage --target (e.g. "agent" vs "reference")
  buildContexts?: Record<string, string>,
): Promise<DockerImageIdentity> {
  const key = [
    benchmarkDir,
    dockerfile,
    ref,
    JSON.stringify(buildArgs ?? {}),
    target ?? "",
    JSON.stringify(buildContexts ?? {}),
  ].join("|");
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
    ...Object.entries(buildContexts ?? {}).flatMap(([name, path]) => ["--build-context", `${name}=${path}`]),
    benchmarkDir,
  ];
  const built = await exec("docker", argv, { cwd: benchmarkDir, timeoutMs: 30 * 60 * 1000 });
  if (built.exitCode !== 0) {
    throw new Error(
      `docker build failed for ${ref} (exit ${built.exitCode}).\nstdout:\n${built.stdout}\nstderr:\n${built.stderr}`,
    );
  }

  const identity = await inspectImage(ref);
  builtImages.set(key, identity);
  trackImageForCleanup(ref);
  return identity;
}

export function workspacePreparationDockerfile(command: string): string {
  return [
    "# syntax=docker/dockerfile:1",
    "ARG BASE_IMAGE",
    "FROM ${BASE_IMAGE}",
    `RUN --mount=type=bind,from=workspace,target=/workspace,ro cd /workspace && ${command}`,
    "",
  ].join("\n");
}

export async function prepareBenchmarkImage(
  baseImage: DockerImageIdentity,
  workspaceDir: string,
  ref: string,
  command: string,
): Promise<DockerImageIdentity> {
  const dockerfile = workspacePreparationDockerfile(command);
  const digest = createHash("sha256").update(dockerfile).digest("hex").slice(0, 16);
  const contextDir = join(tmpdir(), `metabench-workspace-prepare-${digest}`);
  await mkdir(contextDir, { recursive: true });
  await writeFile(join(contextDir, "Dockerfile"), dockerfile, "utf8");
  return buildImage(
    contextDir,
    "Dockerfile",
    ref,
    { BASE_IMAGE: baseImage.ref },
    undefined,
    { workspace: workspaceDir },
  );
}

export async function inspectImage(
  ref: string,
  run: typeof exec = exec,
): Promise<DockerImageIdentity> {
  const inspect = await run(
    "docker",
    ["image", "inspect", "--format", "{{.Id}}", ref],
    { timeoutMs: 60_000 },
  );
  if (inspect.exitCode !== 0) {
    throw new Error(
      `docker image inspect failed for ${ref} (exit ${inspect.exitCode}).\nstderr:\n${inspect.stderr}`,
    );
  }
  return { ref, id: inspect.stdout.trim() };
}

export async function removeImage(
  ref: string,
  run: typeof exec = exec,
): Promise<void> {
  await removeDockerArtifact("image", ["rmi", "-f", ref], ["image", "inspect", ref], run);
}

export async function createWorkspaceImage(
  baseImage: DockerImageIdentity,
  workspaceDir: string,
  ref: string,
  owner?: string,
  run: typeof exec = exec,
): Promise<DockerImageIdentity> {
  const name = `metabench-image-${randomBytes(6).toString("hex")}`;
  let image: DockerImageIdentity | undefined;
  let operationError: unknown;
  let commitAttempted = false;
  try {
    await checkedDocker(["create", "--name", name, "--user", "root", baseImage.ref, "/bin/sh", "-c", "sleep 2147483647"], 60_000, run);
    await checkedDocker(["start", name], 60_000, run);
    await checkedDocker(["exec", name, "mkdir", "-p", "/workspace"], 60_000, run);
    await checkedDocker(["cp", `${workspaceDir}/.`, `${name}:/workspace`], 60_000, run);
    if (owner) await checkedDocker(["exec", name, "chown", "-R", owner, "/workspace"], 60_000, run);
    await checkedDocker(["stop", name], 60_000, run);
    commitAttempted = true;
    await checkedDocker(["commit", name, ref], 10 * 60_000, run);
    image = await inspectImage(ref, run);
  } catch (error) {
    operationError = error;
  }

  const errors: unknown[] = operationError ? [operationError] : [];
  try {
    // Always removed regardless of the cleanup mode: this commit helper is
    // build plumbing whose filesystem IS the committed image, not a run artifact.
    await removeDockerArtifact("container", ["rm", "-f", name], ["inspect", name], run);
  } catch (error) {
    errors.push(error);
  }
  if (errors.length > 0 && commitAttempted) {
    try {
      await removeImage(ref, run);
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) {
    throw new AggregateError(errors, "workspace image creation and cleanup failed");
  }
  return image!;
}

export async function removeDockerArtifact(
  kind: "container" | "image" | "network",
  removeArgs: string[],
  inspectArgs: string[],
  run: typeof exec,
): Promise<void> {
  let last = "not attempted";
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const removed = await run("docker", removeArgs, { timeoutMs: 30_000 });
    const inspected = await run("docker", inspectArgs, { timeoutMs: 30_000 });
    const inspectText = `${inspected.stderr}\n${inspected.stdout}`;
    if (
      inspected.exitCode !== 0 &&
      !inspected.timedOut &&
      /no such (?:object|container|image|network)|not found/i.test(inspectText)
    ) {
      return;
    }
    last =
      `remove exit=${removed.exitCode ?? "signal"}, timedOut=${removed.timedOut}; ` +
      `inspect exit=${inspected.exitCode ?? "signal"}, timedOut=${inspected.timedOut}`;
  }
  throw new Error(`docker ${kind} cleanup failed after 3 attempts (${last})`);
}

async function checkedDocker(
  argv: string[],
  timeoutMs = 60_000,
  run: typeof exec = exec,
): Promise<ExecResult> {
  const res = await run("docker", argv, { timeoutMs });
  if (res.exitCode !== 0 || res.timedOut) {
    throw new Error(
      `docker ${argv.join(" ")} failed` +
        ` (exit ${res.exitCode ?? "signal"}, timedOut=${res.timedOut}).\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`,
    );
  }
  return res;
}

// Pure: the `docker run` argv for one benchmark stage. removeOnExit=false
// (cleanup=none) drops --rm so the exited container stays behind for debugging.
export function stageRunArgv(
  req: DockerRunRequest,
  imageRef: string,
  name: string,
  removeOnExit: boolean,
): string[] {
  return [
    "run",
    ...(removeOnExit ? ["--rm"] : []),
    "--name",
    name,
    ...req.mounts.flatMap((m) => ["-v", `${m.host}:${m.container}${m.readonly ? ":ro" : ""}`]),
    ...Object.entries(req.env).flatMap(([k, v]) => ["-e", `${k}=${v}`]),
    ...(req.workdir ? ["-w", req.workdir] : []),
    ...(req.runArgs ?? []),
    imageRef,
    "/bin/sh",
    "-c",
    req.command,
  ];
}

// Stop a container without removing it (cleanup=none keeps it for debugging).
// A container that already exited or no longer exists counts as stopped.
export async function stopDockerContainer(
  name: string,
  run: typeof exec = exec,
): Promise<void> {
  let last = "not attempted";
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const killed = await run("docker", ["kill", name], { timeoutMs: 30_000 });
    const inspected = await run(
      "docker",
      ["inspect", "--format", "{{.State.Running}}", name],
      { timeoutMs: 30_000 },
    );
    const inspectText = `${inspected.stderr}\n${inspected.stdout}`;
    const missing =
      inspected.exitCode !== 0 && !inspected.timedOut && /no such (?:object|container)/i.test(inspectText);
    const stopped = inspected.exitCode === 0 && inspected.stdout.trim() === "false";
    if (missing || stopped) return;
    last =
      `kill exit=${killed.exitCode ?? "signal"}, timedOut=${killed.timedOut}; ` +
      `inspect exit=${inspected.exitCode ?? "signal"}, timedOut=${inspected.timedOut}, ` +
      `state=${inspected.stdout.trim() || "<empty>"}`;
  }
  throw new Error(`docker container stop failed after 3 attempts (${last})`);
}

export async function runInContainer(
  req: DockerRunRequest,
  image: DockerImageIdentity,
): Promise<ExecResult> {
  // Unique name so a timed-out stage can be reaped: the timeout SIGKILLs only
  // the docker CLI client, and --rm cleanup is daemon-side — it never fires for
  // a container whose process keeps running.
  const name = `metabench-${randomBytes(6).toString("hex")}`;
  const keep = keepContainers();
  const argv = stageRunArgv(req, image.ref, name, !keep);
  const result = await exec("docker", argv, { cwd: req.benchmarkDir, timeoutMs: req.timeoutMs });
  if (result.timedOut) {
    if (keep) {
      // cleanup=none keeps the container, but its process is still running
      // after the client was killed — stop it without removing it.
      await stopDockerContainer(name);
    } else {
      // The docker client was killed, so daemon-side --rm may never run. Do not
      // report a completed stage unless removal is confirmed.
      await removeDockerArtifact("container", ["rm", "-f", name], ["inspect", name], exec);
    }
  }
  return result;
}
