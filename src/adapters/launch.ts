// The launch seam: a harness CLI runs either as a host subprocess (open network,
// today's behavior) or inside a network-restricted container attached to the
// egress gateway (restricted network). Both return the SAME streaming handle, so
// each adapter's incremental stdout parsing + mid-run budget/timeout kills are
// unchanged — only the process boundary moves. The arg/env builders are pure and
// unit-tested without docker.
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import type { Readable, Writable } from "node:stream";
import { exec } from "../util/exec.js";
import type { DockerImageIdentity } from "../runner/docker.js";
import { harnessImageKey } from "./harness-images.js";
import { OPENCODE_PROVIDER_ENV } from "./opencode-config.js";
import type { AdapterNetwork } from "./types.js";

export type LaunchNetwork =
  | { mode: "open" }
  // Containerized. With dockerNetwork+proxyUrl the agent is on the airtight
  // egress gateway (restricted); without them it runs on the default network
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
  // at the container path, …). Merged over process.env on the host path; passed
  // via -e on the container path.
  env: Record<string, string>;
  // Auth/provider env forwarded via -e in container mode (never logged). On the
  // host path the child inherits process.env so this is unused there.
  secretEnv?: Record<string, string>;
  workspaceDir: string;
  network: LaunchNetwork;
  image?: DockerImageIdentity; // required when restricted
  configMounts?: ConfigMount[];
  containerName?: string; // injected for deterministic tests
}

export interface LaunchHandle {
  stdin: Writable;
  stdout: Readable;
  stderr: Readable;
  kill(signal: NodeJS.Signals): void;
  onClose(cb: (code: number | null) => void): void;
  onError(cb: (err: Error) => void): void;
  containerImage?: DockerImageIdentity;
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

// Host-path env: process.env overlaid with the spec's env and secrets (the exact
// object today's adapters build inline).
export function mergeHostEnv(spec: LaunchSpec): NodeJS.ProcessEnv {
  return { ...process.env, ...spec.env, ...(spec.secretEnv ?? {}) };
}

function currentDockerUser(): string | undefined {
  if (typeof process.getuid !== "function" || typeof process.getgid !== "function") return undefined;
  const uid = process.getuid();
  const gid = process.getgid();
  if (!Number.isInteger(uid) || !Number.isInteger(gid) || uid === 0) return undefined;
  return `${uid}:${gid}`;
}

// Pure: the full `docker run` argv for the restricted path. Deterministic given a
// container name, so it is asserted in tests without docker present.
export function buildDockerRunArgs(spec: LaunchSpec, name: string): string[] {
  if (spec.network.mode !== "container") {
    throw new Error("buildDockerRunArgs requires a container network");
  }
  if (!spec.image) throw new Error("containerized launch requires a harness image");
  const net = spec.network;
  const args = ["run", "-i", "--rm", "--name", name];
  const user = currentDockerUser();
  if (user) args.push("--user", user);
  // Egress gateway (restricted): attach to the internal network and point the
  // proxy env at the allowlisting proxy. Without it (sandbox-only) the container
  // uses the default network (full internet) — the win there is filesystem
  // isolation (only /workspace is mounted), not egress control.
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
  args.push("-v", `${spec.workspaceDir}:/workspace`);
  for (const m of spec.configMounts ?? []) args.push("-v", `${m.hostDir}:${m.containerDir}`);
  args.push("-w", "/workspace");
  for (const [k, v] of Object.entries(spec.env)) args.push("-e", `${k}=${v}`);
  for (const [k, v] of Object.entries(spec.secretEnv ?? {})) args.push("-e", `${k}=${v}`);
  args.push(spec.image.ref, spec.bin, ...spec.args);
  return args;
}

// Auth/provider env each harness forwards into the container. Present values only.
const AUTH_ENV_KEYS: Record<string, readonly string[]> = {
  "claude-code": [
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "ANTHROPIC_BASE_URL",
    "CLAUDE_CODE_USE_BEDROCK",
    "CLAUDE_CODE_USE_VERTEX",
  ],
  codex: ["OPENAI_API_KEY", "CODEX_ACCESS_TOKEN", "OPENAI_BASE_URL"],
  opencode: [...OPENCODE_PROVIDER_ENV, "OPENAI_BASE_URL", "ANTHROPIC_BASE_URL"],
};

export function collectAuthEnv(harness: string, env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of AUTH_ENV_KEYS[harnessImageKey(harness)] ?? []) {
    const v = env[k];
    if (v) out[k] = v;
  }
  return out;
}

function wrapChild(child: ChildProcess, onKill?: (signal: NodeJS.Signals) => void): LaunchHandle {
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
    onClose: (cb) => {
      child.on("close", (code) => cb(code));
    },
    onError: (cb) => {
      child.on("error", cb);
    },
  };
}

// Launch the CLI. Host path = today's spawn; restricted path = `docker run -i`
// with the same stdio, plus a container-aware kill (SIGTERM to the docker client
// does not stop the container — reap it like runInContainer does).
export function launchHarness(spec: LaunchSpec): LaunchHandle {
  if (spec.network.mode === "open") {
    const child = spawn(spec.bin, spec.args, {
      cwd: spec.workspaceDir,
      env: mergeHostEnv(spec),
      stdio: ["pipe", "pipe", "pipe"],
    });
    return wrapChild(child);
  }
  const name = spec.containerName ?? `metabench-harness-${randomBytes(6).toString("hex")}`;
  const argv = buildDockerRunArgs(spec, name);
  const child = spawn("docker", argv, {
    cwd: spec.workspaceDir,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const handle = wrapChild(child, () => {
    void exec("docker", ["rm", "-f", name], { timeoutMs: 60_000 }).catch(() => {});
  });
  handle.containerImage = spec.image;
  return handle;
}
