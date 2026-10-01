import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { exec, type ExecResult } from "../util/exec.js";
import type { DockerMount } from "../benchmarks/manifest.js";
import {
  forgetCleanupArtifact,
  journalCleanupArtifact,
  journalRunContainer,
  journalScratchImage,
  recoverCleanupJournals,
  trackImageForCleanup,
} from "./cleanup.js";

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
  // Copy the container's /workspace here before the container is removed.
  // Used for the judge image, whose build products otherwise disappear with it.
  captureWorkspaceTo?: string;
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
    const detail = res.stderr.trim();
    throw new Error(
      `Docker is required for benchmark execution (is the Docker daemon running?)${detail ? `: ${detail}` : "."}`,
    );
  }
}

// Injectable sleep for retry/backoff waits; tests pass a no-op to stay fast.
export type SleepFn = (ms: number) => Promise<void>;
export const defaultSleep: SleepFn = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Pause before the single retry of a transient docker build failure.
export const BUILD_RETRY_DELAY_MS = 2_000;

// Backoff between cleanup attempts: a transient daemon stall needs time to
// recover, so attempts escalate instead of hammering the daemon in one instant.
export const CLEANUP_BACKOFF_MS = [250, 500] as const;

// Concrete transport/registry failures only. Build output includes arbitrary
// command logs, so generic words such as "npm" and "timeout" are not retryable.
const TRANSIENT_NETWORK_BUILD_FAILURE =
  /dial tcp(?: [^\r\n]{1,200})?: (?:i\/o timeout|connect: connection refused)|lookup [^\r\n]{1,200}: i\/o timeout|net\/http: (?:request canceled|TLS handshake timeout)|TLS handshake timeout|temporary failure (?:in name resolution|resolving)|could not resolve host|name or service not known|network is unreachable|connection reset by peer|connect: connection refused|getaddrinfo EAI_AGAIN|read ECONNRESET|connect (?:ETIMEDOUT|ENETUNREACH|ECONNREFUSED)|client\.timeout exceeded while awaiting headers|toomanyrequests|failed to fetch anonymous token/i;

export async function buildImage(
  benchmarkDir: string,
  dockerfile: string, // relative to benchmarkDir
  ref: string,        // resolved tag
  buildArgs?: Record<string, string>,
  target?: string,    // multi-stage --target (e.g. "agent" vs "reference")
  buildContexts?: Record<string, string>,
  run: typeof exec = exec,
  sleep: SleepFn = defaultSleep,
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
  trackImageForCleanup(ref);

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
  // Builds depend on the network (base-image pulls, npm/apt fetches), so a
  // transient flake is retried exactly once; a permanent failure throws as-is.
  let built = await run("docker", argv, { cwd: benchmarkDir, timeoutMs: 30 * 60 * 1000 });
  const firstFailure = `${built.stderr}\n${built.stdout}`;
  const transientFailure = firstFailure.match(TRANSIENT_NETWORK_BUILD_FAILURE)?.[0];
  let retriedFailure: ExecResult | undefined;
  if (built.exitCode !== 0 && transientFailure) {
    retriedFailure = built;
    process.stderr.write(
      `[metabench] transient docker build failure for ${ref}: ${transientFailure}; ` +
        `retrying once after ${BUILD_RETRY_DELAY_MS}ms\n`,
    );
    await sleep(BUILD_RETRY_DELAY_MS);
    built = await run("docker", argv, { cwd: benchmarkDir, timeoutMs: 30 * 60 * 1000 });
  }
  if (built.exitCode !== 0) {
    const detail = retriedFailure
      ? `\ninitial transient failure:\nstdout:\n${retriedFailure.stdout}\nstderr:\n${retriedFailure.stderr}` +
        `\nfinal failure:\nstdout:\n${built.stdout}\nstderr:\n${built.stderr}`
      : `\nstdout:\n${built.stdout}\nstderr:\n${built.stderr}`;
    throw new Error(`docker build failed for ${ref} (exit ${built.exitCode}).${detail}`);
  }

  const identity = await inspectImage(ref, run);
  builtImages.set(key, identity);
  return identity;
}

// The prepare command warms caches in the image user's HOME, which the root
// judge uses. A non-root agent runs as the host uid with HOME=/tmp (see
// launch.ts), so for that agent (AGENT_USER set) the command runs again with
// HOME=/tmp and the result is handed to that uid. Neither a copy of the first
// cache nor a chmod works: clang's module cache embeds its absolute path, and
// SwiftPM refuses to copy cached repos another user owns. The image HOME itself
// is unchanged, so later root layers (the composed CLI install) never leave
// root-owned files in /tmp.
export function workspacePreparationDockerfile(command: string): string {
  const mount = "RUN --mount=type=bind,from=workspace,target=/workspace,ro";
  return [
    "# syntax=docker/dockerfile:1",
    "ARG BASE_IMAGE",
    "FROM ${BASE_IMAGE}",
    `${mount} cd /workspace && ${command}`,
    "ARG AGENT_USER",
    // The HOME=/tmp handoff to the agent uid needs root; an image whose USER is
    // already non-root keeps the single pass above.
    `${mount} { [ -z "$AGENT_USER" ] || [ "$(id -u)" != 0 ]; } && exit 0; cd /workspace && export HOME=/tmp && ${command}`,
    'RUN if [ -n "$AGENT_USER" ] && [ "$(id -u)" = 0 ]; then find /tmp -mindepth 1 -maxdepth 1 -exec chown -R "$AGENT_USER" {} +; fi',
    "",
  ].join("\n");
}

// Builds a Metabench-generated Dockerfile from a private per-build context: a
// fixed name in a shared /tmp could be pre-created by another local user to
// swap the Dockerfile. Memoized on the Dockerfile text rather than the random
// context dir, so a matrix builds each generated image once per process.
export async function buildGeneratedImage(
  dockerfileText: string,
  ref: string,
  buildArgs: Record<string, string>,
  buildContexts?: Record<string, string>,
  run: typeof exec = exec,
): Promise<DockerImageIdentity> {
  const key = ["generated", dockerfileText, ref, JSON.stringify(buildArgs), JSON.stringify(buildContexts ?? {})].join("|");
  const cached = builtImages.get(key);
  if (cached) return cached;
  const contextDir = await mkdtemp(join(tmpdir(), "metabench-build-"));
  try {
    await writeFile(join(contextDir, "Dockerfile"), dockerfileText, "utf8");
    const identity = await buildImage(contextDir, "Dockerfile", ref, buildArgs, undefined, buildContexts, run);
    builtImages.set(key, identity);
    return identity;
  } finally {
    await rm(contextDir, { recursive: true, force: true });
  }
}

export async function prepareBenchmarkImage(
  baseImage: DockerImageIdentity,
  workspaceDir: string,
  ref: string,
  command: string,
): Promise<DockerImageIdentity> {
  return buildGeneratedImage(
    workspacePreparationDockerfile(command),
    ref,
    // The agent's `--user` (launch.ts): the host uid:gid, unset for root.
    { BASE_IMAGE: baseImage.ref, AGENT_USER: process.getuid?.() ? `${process.getuid()}:${process.getgid?.()}` : "" },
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
  sleep: SleepFn = defaultSleep,
): Promise<void> {
  await removeDockerArtifact("image", ["rmi", "-f", ref], ["image", "inspect", ref], run, sleep);
  forgetCleanupArtifact({ kind: "image", ref, action: "remove" });
}

export async function recoverStaleDockerArtifacts(): Promise<{ recovered: number; deferred: number }> {
  return recoverCleanupJournals(async (artifact) => {
    if (artifact.kind === "container") {
      if (artifact.action === "stop") {
        await stopDockerContainer(artifact.ref);
      } else {
        await removeDockerArtifact(
          "container",
          ["rm", "-f", artifact.ref],
          ["inspect", artifact.ref],
          exec,
        );
      }
      return;
    }
    if (artifact.kind === "image") {
      await removeImage(artifact.ref);
      return;
    }
    if (artifact.kind === "network") {
      await removeDockerArtifact(
        "network",
        ["network", "rm", artifact.ref],
        ["network", "inspect", artifact.ref],
        exec,
      );
      return;
    }

    const target = resolve(artifact.ref);
    const tempRoot = resolve(tmpdir());
    if (
      dirname(target) !== tempRoot ||
      !basename(target).startsWith("metabench-") ||
      relative(tempRoot, target).startsWith("..")
    ) {
      throw new Error(`refusing to remove unsafe cleanup path: ${artifact.ref}`);
    }
    await rm(target, { recursive: true, force: true });
  });
}

export async function createWorkspaceImage(
  baseImage: DockerImageIdentity,
  workspaceDir: string,
  ref: string,
  owner?: string,
  run: typeof exec = exec,
  sleep: SleepFn = defaultSleep,
): Promise<DockerImageIdentity> {
  const name = `metabench-image-${randomBytes(6).toString("hex")}`;
  const helperArtifact = { kind: "container", ref: name, action: "remove" } as const;
  journalCleanupArtifact(helperArtifact);
  let image: DockerImageIdentity | undefined;
  let operationError: unknown;
  let commitAttempted = false;
  try {
    await checkedDocker(["create", "--name", name, "--user", "root", baseImage.ref, "/bin/sh", "-c", "sleep 2147483647"], 60_000, run);
    await checkedDocker(["start", name], 60_000, run);
    await checkedDocker(["exec", name, "mkdir", "-p", "/workspace"], 60_000, run);
    await checkedDocker(["cp", `${workspaceDir}/.`, `${name}:/workspace`], 60_000, run);
    if (owner) await checkedDocker(["exec", name, "chown", "-R", owner, "/workspace"], 60_000, run);
    // `sleep` as PID 1 ignores SIGTERM, so a graceful stop would just wait out
    // the grace period (inside the agent's measured wall clock).
    await checkedDocker(["stop", "-t", "0", name], 60_000, run);
    commitAttempted = true;
    journalScratchImage(ref);
    await checkedDocker(["commit", name, ref], 10 * 60_000, run);
    image = await inspectImage(ref, run);
  } catch (error) {
    operationError = error;
  }

  const errors: unknown[] = operationError ? [operationError] : [];
  try {
    // Always removed regardless of the cleanup mode: this commit helper is
    // build plumbing whose filesystem IS the committed image, not a run artifact.
    await removeDockerArtifact("container", ["rm", "-f", name], ["inspect", name], run, sleep);
    forgetCleanupArtifact(helperArtifact);
  } catch (error) {
    errors.push(error);
  }
  if (errors.length > 0 && commitAttempted) {
    try {
      await removeImage(ref, run, sleep);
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
  sleep: SleepFn = defaultSleep,
): Promise<void> {
  let last = "not attempted";
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    if (attempt > 1) await sleep(CLEANUP_BACKOFF_MS[attempt - 2]!);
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

// A `--mount` bind spec. Unlike `-v host:container`, it can express a host path
// containing ':' (e.g. a timestamped results dir); fields holding a comma or
// quote are CSV-quoted as Docker's --mount parser expects.
export function bindMountSpec(host: string, container: string, readonly = false): string {
  const field = (value: string): string => (/[",]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value);
  return ["type=bind", field(`source=${host}`), field(`target=${container}`), ...(readonly ? ["readonly"] : [])].join(",");
}

// Pure: the `docker run` argv for one benchmark stage. The named container is
// deliberately retained until runInContainer inspects trusted Docker state.
export function stageRunArgv(
  req: DockerRunRequest,
  imageRef: string,
  name: string,
): string[] {
  const runArgs = [...(req.runArgs ?? [])];
  const separator = runArgs.indexOf("--");
  runArgs.splice(separator < 0 ? runArgs.length : separator, 0, "--sig-proxy=false");
  return [
    "run",
    "--name",
    name,
    ...req.mounts.flatMap((m) => ["--mount", bindMountSpec(m.host, m.container, m.readonly)]),
    ...Object.entries(req.env).flatMap(([k, v]) => ["-e", `${k}=${v}`]),
    ...(req.workdir ? ["-w", req.workdir] : []),
    ...runArgs,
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
  sleep: SleepFn = defaultSleep,
): Promise<void> {
  let last = "not attempted";
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    if (attempt > 1) await sleep(CLEANUP_BACKOFF_MS[attempt - 2]!);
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
    if (missing || stopped) {
      forgetCleanupArtifact({ kind: "container", ref: name, action: "stop" });
      return;
    }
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
  run: typeof exec = exec,
  sleep: SleepFn = defaultSleep,
): Promise<ExecResult> {
  // Keep the unique named container until its state is inspected. Docker-run
  // exit 125 and stderr are not trustworthy provenance: the graded command can
  // produce both. Explicit cleanup replaces --rm after classification.
  const name = `metabench-${randomBytes(6).toString("hex")}`;
  const containerArtifact = journalRunContainer(name);
  const argv = stageRunArgv(req, image.ref, name);
  const result = await run("docker", argv, { cwd: req.benchmarkDir, timeoutMs: req.timeoutMs });
  // Copy before reap on every outcome. A failed copy is logged and ignored so
  // a judge score is not discarded because the workspace could not be saved.
  if (req.captureWorkspaceTo) {
    await captureContainerWorkspace(name, req.captureWorkspaceTo, run);
  }
  const reapContainer = async (): Promise<void> => {
    if (containerArtifact.action === "stop") {
      await stopDockerContainer(name, run, sleep);
    } else {
      await removeDockerArtifact("container", ["rm", "-f", name], ["inspect", name], run, sleep);
      forgetCleanupArtifact(containerArtifact);
    }
  };
  if (result.timedOut) {
    // cleanup=none keeps the container, but its process is still running after
    // the client was killed — stop it without removing it.
    await reapContainer();
    return result;
  }

  let infrastructureError: unknown;
  if (result.exitCode !== 0) {
    try {
      await assertContainerCommandCompleted(name, result.exitCode, run);
    } catch (error) {
      infrastructureError = error;
    }
  }

  let cleanupError: unknown;
  try {
    await reapContainer();
  } catch (error) {
    cleanupError = error;
  }
  if (infrastructureError && cleanupError) {
    throw new AggregateError(
      [infrastructureError, cleanupError],
      "docker stage failed before execution and its container could not be cleaned up",
    );
  }
  if (cleanupError) throw cleanupError;
  if (infrastructureError) throw infrastructureError;
  return result;
}

async function captureContainerWorkspace(
  name: string,
  dest: string,
  run: typeof exec,
): Promise<void> {
  try {
    await mkdir(dest, { recursive: true });
    const copied = await run("docker", ["cp", `${name}:/workspace/.`, dest], { timeoutMs: 10 * 60_000 });
    if (copied.exitCode !== 0 || copied.timedOut) {
      const detail = copied.stderr.trim() || copied.stdout.trim() || "docker cp failed";
      process.stderr.write(`[metabench] judge workspace copy failed: ${detail}\n`);
      return;
    }
    const mode = await run("chmod", ["-R", "u+rwX", dest], { timeoutMs: 60_000 });
    if (mode.exitCode !== 0 || mode.timedOut) {
      const detail = mode.stderr.trim() || mode.stdout.trim() || "chmod failed";
      process.stderr.write(`[metabench] judge workspace chmod failed: ${detail}\n`);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`[metabench] judge workspace copy failed: ${message}\n`);
  }
}

async function assertContainerCommandCompleted(
  name: string,
  dockerRunExitCode: number | null,
  run: typeof exec,
): Promise<void> {
  const inspected = await run(
    "docker",
    ["inspect", "--format", "{{json .State}}", name],
    { timeoutMs: 30_000 },
  );
  if (inspected.exitCode !== 0 || inspected.timedOut) {
    throw new Error(
      `docker stage did not create an inspectable container (exit ${inspected.exitCode ?? "signal"}, ` +
        `timedOut=${inspected.timedOut}): ${inspected.stderr.trim() || "<empty>"}`,
    );
  }

  let state: { StartedAt?: unknown; Error?: unknown; Status?: unknown; ExitCode?: unknown };
  try {
    state = JSON.parse(inspected.stdout) as {
      StartedAt?: unknown;
      Error?: unknown;
      Status?: unknown;
      ExitCode?: unknown;
    };
  } catch {
    throw new Error("docker stage returned invalid container state");
  }
  const startedAt = typeof state.StartedAt === "string" ? state.StartedAt : "";
  const stateError = typeof state.Error === "string" ? state.Error.trim() : "";
  const status = typeof state.Status === "string" ? state.Status : "";
  const exitCode = typeof state.ExitCode === "number" ? state.ExitCode : undefined;
  if (
    !startedAt ||
    startedAt.startsWith("0001-01-01T00:00:00") ||
    stateError ||
    status !== "exited" ||
    exitCode !== dockerRunExitCode
  ) {
    throw new Error(
      `docker stage did not complete as a verified container command` +
        (stateError ? `: ${stateError}` : ""),
    );
  }
}
