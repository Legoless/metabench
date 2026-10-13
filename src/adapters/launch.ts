// The launch seam: real harness CLIs run inside a container. The open subprocess
// path remains for trusted/manual callers that do not execute untrusted agent
// code. Container mode may use the default network for open egress or attach to
// the egress gateway for restricted network modes.
// Both return the SAME streaming handle, so each adapter's incremental stdout
// parsing is unchanged — only the process boundary moves. The arg/env builders
// are pure and unit-tested without docker.
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { tmpdir } from "node:os";
import type { Readable, Writable } from "node:stream";
import { exec, type ExecResult, shouldDetachChildren, trackDetachedChild } from "../util/exec.js";
import {
  forgetCleanupArtifact,
  journalCleanupArtifact,
  journalRunContainer,
  keepContainers,
} from "../runner/cleanup.js";
import {
  CLEANUP_BACKOFF_MS,
  createWorkspaceImage,
  defaultSleep,
  ephemeralImageTag,
  removeImage,
  stopDockerContainer,
  type DockerImageIdentity,
  type SleepFn,
} from "../runner/docker.js";
import { harnessImageKey } from "./harness-images.js";
import { OPENCODE_PROVIDER_ENV } from "./opencode-config.js";
import { credentialBearingUrlValues, isSafeRawSecret, isSensitiveName } from "./secrets.js";
import type { AdapterNetwork } from "./types.js";

export type LaunchNetwork =
  | { mode: "open" }
  // Containerized. With dockerNetwork+proxyUrl the agent is on the hostname-
  // allowlisting egress gateway (restricted); without them it runs on the default network
  // (sandbox-only — filesystem isolation, full internet).
  | { mode: "container"; dockerNetwork?: string; proxyUrl?: string; dns?: string };

export interface ConfigMount {
  hostDir: string;
  containerDir: string;
}

export interface LaunchSpec {
  bin: string;
  args: string[];
  // Non-secret env additions (FORCE_COLOR/NO_COLOR, the config-dir var pointing
  // at the container path, …). Passed via -e on the container path and merged
  // over process.env only for trusted/manual open subprocess callers.
  env: Record<string, string>;
  // Auth/provider env forwarded via a temporary docker --env-file in container
  // mode, so secret values do not appear in docker client argv. Trusted/manual
  // open subprocess callers receive the same values through their child env.
  secretEnv?: Record<string, string>;
  workspaceDir: string;
  network: LaunchNetwork;
  image?: DockerImageIdentity; // required when containerized
  configMounts?: ConfigMount[];
  // Removes per-run credential/config clones after the child terminates. The
  // prepared seed is adapter-owned and disposed after the benchmark matrix.
  cleanup?: () => Promise<void> | void;
  containerName?: string; // injected for deterministic tests
}

export class LaunchCleanupError extends Error {
  constructor(cause: unknown) {
    super("harness launch cleanup failed", { cause });
    this.name = "LaunchCleanupError";
  }
}

export interface LaunchHandle {
  stdin: Writable;
  stdout: Readable;
  stderr: Readable;
  kill(signal: NodeJS.Signals): void;
  // Fires as soon as the child terminates, before async copy-back/cleanup.
  onExit(cb: () => void): void;
  onClose(cb: (cleanupError: LaunchCleanupError | undefined, code: number | null) => void): void;
  onError(cb: (err: Error) => void): void;
  containerImage?: DockerImageIdentity;
}

export interface LaunchExit {
  code: number | null;
  spawnError?: Error;
  timedOut?: boolean;
}

// Resolves when the launched CLI exits. With timeoutMs (the agent-phase
// deadline), an over-long run is SIGTERMed, escalated to SIGKILL after 5s, and
// resolves with timedOut:true once the process actually closes.
export function waitForLaunchExit(handle: LaunchHandle, timeoutMs?: number): Promise<LaunchExit> {
  return new Promise((resolve, reject) => {
    let timedOut = false;
    let forceTimer: NodeJS.Timeout | undefined;
    const timer =
      timeoutMs !== undefined && timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            handle.kill("SIGTERM");
            forceTimer = setTimeout(() => handle.kill("SIGKILL"), 5_000);
            forceTimer.unref();
          }, timeoutMs)
        : undefined;
    timer?.unref();
    const clearDeadline = (): void => {
      clearTimeout(timer);
      clearTimeout(forceTimer);
    };
    handle.onExit(clearDeadline);
    handle.onClose((cleanupError, code) => {
      clearDeadline();
      if (cleanupError) {
        reject(cleanupError);
        return;
      }
      resolve({ code, ...(timedOut ? { timedOut: true } : {}) });
    });
    handle.onError((error) => {
      clearDeadline();
      if (error instanceof LaunchCleanupError) {
        reject(error);
        return;
      }
      resolve({ code: null, spawnError: error, ...(timedOut ? { timedOut: true } : {}) });
    });
  });
}

// All proxy env vars set on the agent container — upper + lower case (clients
// differ) and ALL_PROXY. NO_PROXY is emptied so nothing bypasses the gateway.
export const PROXY_ENV_KEYS = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "http_proxy",
  "https_proxy",
  "ALL_PROXY",
  "all_proxy",
] as const;

// Map the orchestrator's AdapterNetwork (or its absence) to a LaunchNetwork.
// containerize drives the container path; the egress fields are carried only when
// the gateway is present (restricted mode).
export function toLaunchNetwork(network: AdapterNetwork | undefined): LaunchNetwork {
  if (!network || !network.containerize) return { mode: "open" };
  return {
    mode: "container",
    ...(network.dockerNetwork ? { dockerNetwork: network.dockerNetwork } : {}),
    ...(network.proxyUrl ? { proxyUrl: network.proxyUrl } : {}),
    ...(network.dns ? { dns: network.dns } : {}),
  };
}

// Host-path env: explicit harness env wins over file/secret values, matching the
// container path and protecting reserved variables such as METABENCH_RUN.
export function mergeHostEnv(spec: LaunchSpec): NodeJS.ProcessEnv {
  return { ...process.env, ...(spec.secretEnv ?? {}), ...spec.env };
}

function currentDockerUser(): string | undefined {
  if (typeof process.getuid !== "function" || typeof process.getgid !== "function") return undefined;
  const uid = process.getuid();
  const gid = process.getgid();
  if (!Number.isInteger(uid) || !Number.isInteger(gid) || uid === 0) return undefined;
  return `${uid}:${gid}`;
}

export function formatDockerEnvFile(env: Record<string, string>): string {
  const lines: string[] = [];
  for (const [k, v] of Object.entries(env)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) throw new Error(`invalid docker env key: ${k}`);
    if (v.includes("\n") || v.includes("\r")) throw new Error(`docker env value for ${k} must be single-line`);
    lines.push(`${k}=${v}`);
  }
  return `${lines.join("\n")}\n`;
}

export async function removeDockerContainer(
  name: string,
  run: typeof exec = exec,
  sleep: SleepFn = defaultSleep,
): Promise<void> {
  let lastRemoval = "not attempted";
  let lastCheck = "not attempted";
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    if (attempt > 1) await sleep(CLEANUP_BACKOFF_MS[attempt - 2]!);
    const removed = await run("docker", ["rm", "-f", name], { timeoutMs: 30_000 });
    lastRemoval = `exit=${removed.exitCode ?? "signal"}, timedOut=${removed.timedOut}, stderr=${removed.stderr.trim() || "<empty>"}`;

    const checked = await run("docker", ["ps", "-a", "--format", "{{.Names}}"], { timeoutMs: 30_000 });
    lastCheck = `exit=${checked.exitCode ?? "signal"}, timedOut=${checked.timedOut}, stderr=${checked.stderr.trim() || "<empty>"}`;
    if (
      checked.exitCode === 0 &&
      !checked.timedOut &&
      !checked.stdout.split(/\r?\n/).includes(name)
    ) {
      forgetCleanupArtifact({ kind: "container", ref: name, action: "remove" });
      return;
    }
  }
  throw new Error(
    `docker container cleanup failed for ${name} after 3 attempts ` +
      `(last remove: ${lastRemoval}; last verification: ${lastCheck})`,
  );
}

function writeSecretEnvFile(env: Record<string, string>): { path: string; cleanup: () => void } | undefined {
  if (Object.keys(env).length === 0) return undefined;
  const dir = mkdtempSync(join(tmpdir(), "metabench-harness-env-"));
  // Journaled: this directory holds forwarded auth env, so a hard kill must not
  // strand it — the next `metabench run` reaps it.
  const artifact = { kind: "path", ref: dir, action: "remove" } as const;
  journalCleanupArtifact(artifact);
  try {
    const path = join(dir, "env");
    writeFileSync(path, formatDockerEnvFile(env), { encoding: "utf8", mode: 0o600 });
    chmodSync(path, 0o600);
    return {
      path,
      cleanup: () => {
        rmSync(dir, { recursive: true, force: true });
        forgetCleanupArtifact(artifact);
      },
    };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    forgetCleanupArtifact(artifact);
    throw error;
  }
}

// Pure: the full `docker run` argv for the container path. Deterministic given a
// container name, so it is asserted in tests without docker present.
export function buildDockerRunArgs(spec: LaunchSpec, name: string, secretEnvFile?: string): string[] {
  if (spec.network.mode !== "container") {
    throw new Error("buildDockerRunArgs requires a container network");
  }
  if (!spec.image) throw new Error("containerized launch requires a harness image");
  if (Object.keys(spec.secretEnv ?? {}).length > 0 && !secretEnvFile) {
    throw new Error("containerized launch with secretEnv requires a docker env-file path");
  }
  const net = spec.network;
  const args = ["run", "-i", "--sig-proxy=false", "--name", name];
  if (secretEnvFile) args.push("--env-file", secretEnvFile);
  const user = currentDockerUser();
  if (user) args.push("--user", user);
  // Egress gateway (restricted): attach to the internal network and point the
  // proxy env at the allowlisting proxy. Without it (sandbox-only) the container
  // uses the default network (full internet) — the win there is filesystem
  // isolation (the workspace is copied into the runtime image), not egress control.
  if (net.dockerNetwork) args.push("--network", net.dockerNetwork);
  // Optional DNS hardening (off unless the orchestrator set it): only the proxy
  // resolves real hosts, so a black-hole resolver on the agent kills DNS-exfil
  // without breaking proxied egress (the agent only resolves the proxy alias via
  // Docker's embedded DNS, which ignores --dns).
  if (net.dns) args.push("--dns", net.dns);
  if (net.proxyUrl) {
    for (const k of PROXY_ENV_KEYS) args.push("-e", `${k}=${net.proxyUrl}`);
    args.push("-e", "NO_PROXY=", "-e", "no_proxy=", "-e", "NODE_USE_ENV_PROXY=1");
  }
  if (user) args.push("-e", "HOME=/tmp");
  // A root host (e.g. a cloud VM unit) keeps the image's root user; claude-code
  // refuses --dangerously-skip-permissions as root unless told it is sandboxed.
  else args.push("-e", "IS_SANDBOX=1");
  for (const m of spec.configMounts ?? []) args.push("-v", `${m.hostDir}:${m.containerDir}`);
  args.push("-w", "/workspace");
  for (const [k, v] of Object.entries(spec.env)) args.push("-e", `${k}=${v}`);
  args.push(spec.image.ref, spec.bin, ...spec.args);
  return args;
}

// Auth/provider env each harness forwards into the container. Present values only.
const AUTH_ENV_KEYS: Record<string, readonly string[]> = {
  // The OAuth token env value is written into the run home, never forwarded.
  antigravity: [],
  "claude-code": [
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "ANTHROPIC_BASE_URL",
    // Not CLAUDE_CODE_USE_BEDROCK/VERTEX: their cloud credentials and hosts are
    // not forwarded, so a stray host flag would only break the containerized CLI.
  ],
  codex: ["OPENAI_API_KEY", "CODEX_ACCESS_TOKEN", "OPENAI_BASE_URL"],
  grok: ["XAI_API_KEY", "GROK_CODE_XAI_API_KEY"],
  kimicode: [
    "KIMI_MODEL_NAME",
    "KIMI_MODEL_API_KEY",
    "KIMI_MODEL_PROVIDER_TYPE",
    "KIMI_MODEL_BASE_URL",
    "KIMI_MODEL_MAX_CONTEXT_SIZE",
    "KIMI_MODEL_CAPABILITIES",
    "KIMI_MODEL_DISPLAY_NAME",
    "KIMI_MODEL_MAX_OUTPUT_SIZE",
    "KIMI_MODEL_REASONING_KEY",
    "KIMI_MODEL_THINKING_EFFORT",
    "KIMI_MODEL_ADAPTIVE_THINKING",
    "KIMI_MODEL_MAX_COMPLETION_TOKENS",
    "KIMI_MODEL_TEMPERATURE",
    "KIMI_MODEL_TOP_P",
    "KIMI_MODEL_THINKING_KEEP",
  ],
  musecode: ["META_API_KEY"],
  opencode: [...OPENCODE_PROVIDER_ENV, "OPENAI_BASE_URL", "ANTHROPIC_BASE_URL"],
};

const AUTH_SECRET_ENV_KEYS: Record<string, readonly string[]> = {
  antigravity: ["METABENCH_ANTIGRAVITY_OAUTH_TOKEN"],
  "claude-code": ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"],
  codex: ["OPENAI_API_KEY", "CODEX_ACCESS_TOKEN"],
  grok: ["XAI_API_KEY", "GROK_CODE_XAI_API_KEY"],
  kimicode: ["KIMI_MODEL_API_KEY"],
  musecode: ["META_API_KEY"],
  opencode: OPENCODE_PROVIDER_ENV,
};

export function collectAuthEnv(
  harness: string,
  env: NodeJS.ProcessEnv,
  extraKeys: readonly string[] = [],
): Record<string, string> {
  const out: Record<string, string> = {};
  const keys = new Set([...(AUTH_ENV_KEYS[harnessImageKey(harness)] ?? []), ...extraKeys]);
  for (const k of keys) {
    const v = env[k];
    if (v) out[k] = v;
  }
  return out;
}

export function collectSecretValues(
  harness: string,
  env: NodeJS.ProcessEnv,
  extraKeys: readonly string[] = [],
): string[] {
  const key = harnessImageKey(harness);
  const builtIn = new Set(AUTH_SECRET_ENV_KEYS[key] ?? []);
  const values = new Set<string>();
  for (const name of new Set([...builtIn, ...extraKeys])) {
    const value = env[name];
    if (!value) continue;
    // A declared non-credential companion (CLAUDE_CODE_USE_BEDROCK=1,
    // AWS_REGION=us-east-1) is still forwarded, but cannot be raw-scrubbed
    // safely, so it is not registered as a secret. Credential-named keys stay
    // registered and fail loudly when too short to scrub.
    if (!builtIn.has(name) && !isSensitiveName(name) && !isSafeRawSecret(value)) continue;
    values.add(value);
  }
  for (const name of AUTH_ENV_KEYS[key] ?? []) {
    const value = env[name];
    if (!value) continue;
    for (const secret of credentialBearingUrlValues(value)) values.add(secret);
  }
  return [...values];
}

function wrapChild(
  child: ChildProcess,
  onKill?: (signal: NodeJS.Signals) => void,
  finalize?: () => Promise<void> | void,
): LaunchHandle {
  let exited = false;
  const exitCallbacks = new Set<() => void>();
  const markExited = (): void => {
    if (exited) return;
    exited = true;
    for (const callback of exitCallbacks) callback();
    exitCallbacks.clear();
  };
  child.once("close", markExited);
  child.once("error", markExited);

  let finalizing: Promise<void> | undefined;
  const finish = (): Promise<void> => {
    finalizing ??= Promise.resolve().then(async () => {
      if (finalize) await finalize();
    });
    return finalizing;
  };
  if (finalize) {
    child.once("close", () => { void finish().catch(() => {}); });
    child.once("error", () => { void finish().catch(() => {}); });
  }
  // A CLI is free to exit before it has drained the prompt — it crashes, the
  // provider refuses the request, or metabench kills it on a deadline. The
  // pending write then raises EPIPE on stdin, and with no listener Node turns
  // that into an unhandled 'error' that aborts an otherwise-recoverable run.
  // Every adapter writes the prompt this way, so swallow it once, here.
  child.stdin?.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code === "EPIPE" || err.code === "ERR_STREAM_DESTROYED") return;
    throw err;
  });

  return {
    stdin: child.stdin!,
    stdout: child.stdout!,
    stderr: child.stderr!,
    kill: (signal) => {
      try {
        child.kill(signal);
      } catch {
        /* already dead */
      }
      if (onKill) onKill(signal);
    },
    onExit: (cb) => {
      if (exited) cb();
      else exitCallbacks.add(cb);
    },
    onClose: (cb) => {
      child.on("close", (code) => {
        void finish().then(
          () => cb(undefined, code),
          (error) => cb(new LaunchCleanupError(error), code),
        );
      });
    },
    onError: (cb) => {
      child.on("error", (err) => {
        void finish().then(
          () => cb(err),
          (error) => cb(new LaunchCleanupError(error)),
        );
      });
    },
  };
}

async function completeCleanup(actions: Array<() => Promise<void> | void>): Promise<void> {
  const errors: unknown[] = [];
  for (const action of actions) {
    try {
      await action();
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, "multiple harness cleanup operations failed");
}

// Launch the CLI. Host path = direct spawn; container path = `docker run -i`
// with the same stdio, plus a container-aware kill (SIGTERM to the docker client
// does not stop the container — reap it like runInContainer does).
export async function launchHarness(spec: LaunchSpec): Promise<LaunchHandle> {
  let cleaned = false;
  const cleanup = async (): Promise<void> => {
    if (cleaned) return;
    cleaned = true;
    await spec.cleanup?.();
  };
  if (spec.network.mode === "open") {
    try {
      const child = spawn(spec.bin, spec.args, {
        cwd: spec.workspaceDir,
        env: mergeHostEnv(spec),
        stdio: ["pipe", "pipe", "pipe"],
      });
      return wrapChild(child, undefined, cleanup);
    } catch (error) {
      await cleanup();
      throw error;
    }
  }
  const name = spec.containerName ?? `metabench-harness-${randomBytes(6).toString("hex")}`;
  let secretFile: ReturnType<typeof writeSecretEnvFile>;
  try {
    secretFile = writeSecretEnvFile(spec.secretEnv ?? {});
  } catch (error) {
    await cleanup();
    throw error;
  }
  if (!spec.image) {
    secretFile?.cleanup();
    await cleanup();
    throw new Error("containerized launch requires a harness image");
  }
  const owner = currentDockerUser();
  // Read the cleanup policy before any container artifact exists: cleanup=none
  // keeps the exited container and its runtime image for debugging; reaping
  // then only ensures a killed container is actually stopped (a no-op for one
  // that exited on its own). Secret env files and credential clones are
  // removed in every mode.
  const keep = keepContainers();
  let runtimeImage: DockerImageIdentity;
  try {
    runtimeImage = await createWorkspaceImage(
      spec.image,
      spec.workspaceDir,
      ephemeralImageTag("agent-workspace"),
      owner,
    );
  } catch (error) {
    secretFile?.cleanup();
    await cleanup();
    throw error;
  }
  let copyBackUnavailable = false;
  const runSpec: LaunchSpec = { ...spec, image: runtimeImage };
  const containerArtifact = journalRunContainer(name);
  let containerReaped: Promise<void> | undefined;
  const reapContainer = (): Promise<void> => {
    containerReaped ??=
      containerArtifact.action === "stop"
        ? stopDockerContainer(name)
        : removeDockerContainer(name);
    return containerReaped;
  };
  let containerStopped: Promise<void> | undefined;
  const stopContainerForCopyBack = (): Promise<void> => {
    containerStopped ??= stopDockerContainer(name);
    return containerStopped;
  };
  let child: ChildProcess;
  try {
    const argv = buildDockerRunArgs(runSpec, name, secretFile?.path);
    child = spawn("docker", argv, {
      cwd: spec.workspaceDir,
      stdio: ["pipe", "pipe", "pipe"],
    });
  } catch (error) {
    try {
      await completeCleanup([
        reapContainer,
        ...(keep ? [] : [() => removeImage(runtimeImage.ref)]),
        () => secretFile?.cleanup(),
        cleanup,
      ]);
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "harness launch and cleanup failed");
    }
    throw error;
  }
  let spawned = false;
  child.once("spawn", () => {
    spawned = true;
  });
  child.once("error", () => {
    // A pre-spawn docker-client error means no container exists to copy from.
    // Later signal-delivery errors can still leave a copyable named container.
    if (!spawned) copyBackUnavailable = true;
  });
  const handle = wrapChild(child, () => {
    // Preserve the stopped container long enough to copy out any checkpoint
    // the agent wrote before the deadline.
    void stopContainerForCopyBack().catch(() => {});
  }, async () => {
    try {
      if (!copyBackUnavailable) {
        if (containerStopped) await containerStopped;
        await copyWorkspaceBack(name, spec.workspaceDir);
      }
    } finally {
      await completeCleanup([
        reapContainer,
        ...(keep ? [] : [() => removeImage(runtimeImage.ref)]),
        () => secretFile?.cleanup(),
        cleanup,
      ]);
    }
  });
  handle.containerImage = spec.image;
  return handle;
}

// Copy the post-run workspace out of the container. The copy lands in a fresh
// sibling directory first and the old workspace is replaced only after the copy
// is confirmed: a failed cp must not destroy a completed run's only output.
// `run` receives the logical `docker cp <src> <dir>`; the default streams it
// through the host tar (see dockerCpThroughTar).
export async function copyWorkspaceBack(
  containerName: string,
  workspaceDir: string,
  run: typeof exec = dockerCpThroughTar,
): Promise<void> {
  const stagingDir = mkdtempSync(join(dirname(workspaceDir), `${basename(workspaceDir)}-copyback-`));
  const res = await run("docker", ["cp", `${containerName}:/workspace/.`, stagingDir], { timeoutMs: 10 * 60_000 });
  if (res.exitCode !== 0 || res.timedOut) {
    await exec("chmod", ["-R", "u+rwX", stagingDir]);
    rmSync(stagingDir, { recursive: true, force: true });
    throw new Error(`docker cp ${containerName}:/workspace/. failed.\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
  }
  // Metabench owns this copy: an agent-left unreadable file or read-only
  // directory must not turn the later diff/grade/cleanup into an infra error.
  await exec("chmod", ["-R", "u+rwX", stagingDir]);
  rmSync(workspaceDir, { recursive: true, force: true });
  renameSync(stagingDir, workspaceDir);
}

// `docker cp <ctr>:<path> <dir>` applies each directory's mode before writing
// into it, so an agent-left read-only directory (0555/000) fails the whole copy
// and loses the run's output. Streaming the archive (`docker cp ... -`) into the
// host tar instead defers directory modes until their contents are written.
function dockerCpThroughTar(_command: string, args: string[], opts: { timeoutMs?: number } = {}): Promise<ExecResult> {
  const [, src, destDir] = args as [string, string, string];
  return new Promise((resolvePromise) => {
    const start = process.hrtime.bigint();
    const detached = shouldDetachChildren();
    const cp = spawn("docker", ["cp", src, "-"], { stdio: ["ignore", "pipe", "pipe"], detached });
    const tar = spawn("tar", ["-xf", "-", "-C", destDir], { stdio: ["pipe", "ignore", "pipe"], detached });
    if (detached) {
      trackDetachedChild(cp);
      trackDetachedChild(tar);
    }
    let stderr = "";
    const collect = (chunk: Buffer): void => {
      stderr += chunk.toString("utf8");
    };
    cp.stderr.on("data", collect);
    tar.stderr.on("data", collect);
    tar.stdin.on("error", () => {}); // tar exited early; its exit code says why
    cp.stdout.pipe(tar.stdin);
    // A tar that dies mid-stream unpipes cp.stdout; drain it so docker cp exits
    // instead of blocking on a full pipe until the timeout.
    tar.once("close", () => cp.stdout.resume());
    let timedOut = false;
    const timer = opts.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          cp.kill("SIGKILL");
          tar.kill("SIGKILL");
        }, opts.timeoutMs)
      : undefined;
    const closed = (child: ChildProcess): Promise<number | null> =>
      new Promise((done) => {
        child.once("close", (code) => done(code));
        child.once("error", (error) => {
          stderr += `\nspawn error: ${error.message}\n`;
          done(null);
        });
      });
    const cpClosed = closed(cp).then((code) => {
      tar.stdin.end(); // a docker client that never started must not hang tar
      return code;
    });
    void Promise.all([cpClosed, closed(tar)]).then(([cpCode, tarCode]) => {
      clearTimeout(timer);
      resolvePromise({
        exitCode: cpCode !== 0 ? cpCode : tarCode,
        signal: null,
        stdout: "",
        stderr,
        timedOut,
        wallClockMs: Number((process.hrtime.bigint() - start) / 1_000_000n),
      });
    });
  });
}
