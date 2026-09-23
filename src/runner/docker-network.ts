import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exec } from "../util/exec.js";
import { forgetCleanupArtifact, journalCleanupArtifact } from "./cleanup.js";
import { bindMountSpec, ensureDockerAvailable, removeDockerArtifact } from "./docker.js";
import { PROXY_SOURCE } from "./proxy-source.js";

// The egress gateway for the agent phase: an `--internal` Docker network (no
// route off-box) plus a dual-homed allowlisting proxy. The agent container
// attaches to ONLY the internal network, so its sole egress path is the proxy's
// hostname allowlist — raw sockets / unset-env / hard-coded IPs cannot bypass it.
// The allowlist checks only the CONNECT hostname (no TLS SNI binding), so other
// sites behind an allowlisted host's shared CDN front can still be reachable.
export interface EgressGateway {
  networkName: string;
  proxyName: string;
  proxyUrl: string; // what the agent container points HTTP(S)_PROXY at
  allow: string[];
  auditLogPath: string; // host path of proxy.log (decision/reason only; never request authority)
  teardown(): Promise<void>;
}

const PROXY_PORT = 8888;
const PROXY_ALIAS = "egress";
// The proxy needs only a Node runtime; reuse a public base image (no build).
const PROXY_IMAGE = process.env.METABENCH_PROXY_IMAGE?.trim() || "node:22-slim";
const STARTUP_TIMEOUT_MS = 30_000;

export async function startEgressGateway(opts: {
  runId: string;
  allow: string[];
  auditLogDir: string; // proxy.log is written here (mounted into the proxy)
}): Promise<EgressGateway> {
  await ensureDockerAvailable();

  const tag = `${opts.runId.slice(0, 8)}-${randomBytes(3).toString("hex")}`;
  const networkName = `metabench-net-${tag}`;
  const proxyName = `metabench-proxy-${tag}`;
  const hostProxyDir = await mkdtemp(join(tmpdir(), "metabench-proxy-"));
  const pathArtifact = { kind: "path", ref: hostProxyDir, action: "remove" } as const;
  const networkArtifact = { kind: "network", ref: networkName, action: "remove" } as const;
  const proxyArtifact = { kind: "container", ref: proxyName, action: "remove" } as const;
  journalCleanupArtifact(pathArtifact);
  const auditLogPath = join(opts.auditLogDir, "proxy.log");

  const teardown = (): Promise<void> => cleanupEgressGateway({ proxyName, networkName, hostProxyDir });

  try {
    await writeFile(join(hostProxyDir, "proxy.js"), PROXY_SOURCE, "utf8");
    journalCleanupArtifact(networkArtifact);
    const created = await exec("docker", ["network", "create", "--internal", networkName], {
      timeoutMs: 60_000,
    });
    if (created.exitCode !== 0) {
      throw new Error(`docker network create failed: ${created.stderr || created.stdout}`);
    }

    journalCleanupArtifact(proxyArtifact);
    const run = await exec(
      "docker",
      [
        "run", "-d", "--rm",
        "--name", proxyName,
        "--network", networkName,
        "--network-alias", PROXY_ALIAS,
        "--mount", bindMountSpec(hostProxyDir, "/proxy", true),
        "--mount", bindMountSpec(opts.auditLogDir, "/auditlog"),
        "-e", `METABENCH_PROXY_ALLOW=${opts.allow.join(",")}`,
        "-e", `METABENCH_PROXY_PORT=${PROXY_PORT}`,
        "-e", "METABENCH_PROXY_LOG=/auditlog/proxy.log",
        PROXY_IMAGE,
        "node", "/proxy/proxy.js",
      ],
      { timeoutMs: 120_000 },
    );
    if (run.exitCode !== 0) {
      throw new Error(`docker run (egress proxy) failed: ${run.stderr || run.stdout}`);
    }

    // Dual-home the proxy: also attach it to the default bridge so it (and ONLY
    // it) can reach the internet. The agent container stays internal-only.
    const connected = await exec("docker", ["network", "connect", "bridge", proxyName], {
      timeoutMs: 60_000,
    });
    if (connected.exitCode !== 0) {
      throw new Error(`docker network connect bridge failed: ${connected.stderr || connected.stdout}`);
    }

    await waitForProxyListening(proxyName);

    return {
      networkName,
      proxyName,
      proxyUrl: `http://${PROXY_ALIAS}:${PROXY_PORT}`,
      allow: opts.allow,
      auditLogPath,
      teardown,
    };
  } catch (err) {
    try {
      await teardown();
    } catch (cleanupError) {
      throw new AggregateError([err, cleanupError], "egress gateway startup and cleanup failed");
    }
    throw err;
  }
}

export async function cleanupEgressGateway(
  opts: { proxyName: string; networkName: string; hostProxyDir: string },
  run: typeof exec = exec,
  removeHostDir: (path: string) => Promise<void> = (path) => rm(path, { recursive: true, force: true }),
): Promise<void> {
  const errors: unknown[] = [];
  // Remove the proxy first (a network refuses removal while endpoints remain),
  // but still attempt every later cleanup when an earlier one fails.
  try {
    await removeDockerArtifact("container", ["rm", "-f", opts.proxyName], ["inspect", opts.proxyName], run);
    forgetCleanupArtifact({ kind: "container", ref: opts.proxyName, action: "remove" });
  } catch (error) {
    errors.push(error);
  }
  try {
    await removeDockerArtifact(
      "network",
      ["network", "rm", opts.networkName],
      ["network", "inspect", opts.networkName],
      run,
    );
    forgetCleanupArtifact({ kind: "network", ref: opts.networkName, action: "remove" });
  } catch (error) {
    errors.push(error);
  }
  try {
    await removeHostDir(opts.hostProxyDir);
    forgetCleanupArtifact({ kind: "path", ref: opts.hostProxyDir, action: "remove" });
  } catch (error) {
    errors.push(error);
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, "egress gateway teardown failed");
}

// Block until the proxy logs that it is listening (so the repeat loop never runs
// against a not-yet-ready proxy). Detect an early crash and surface its logs.
async function waitForProxyListening(proxyName: string): Promise<void> {
  const deadline = Date.now() + STARTUP_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const logs = await exec("docker", ["logs", proxyName], { timeoutMs: 10_000 });
    if (/metabench-proxy listening/.test(logs.stdout) || /metabench-proxy listening/.test(logs.stderr)) {
      return;
    }
    const running = await exec("docker", ["inspect", "-f", "{{.State.Running}}", proxyName], {
      timeoutMs: 10_000,
    });
    if (running.exitCode === 0 && running.stdout.trim() === "false") {
      throw new Error(`egress proxy exited before listening:\n${logs.stdout}\n${logs.stderr}`);
    }
    await delay(300);
  }
  throw new Error(`egress proxy did not start listening within ${STARTUP_TIMEOUT_MS / 1000}s`);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Count DENY lines in the proxy audit log (best effort) for result provenance.
export function countDenied(auditLog: string): number {
  let n = 0;
  for (const line of auditLog.split("\n")) {
    if (/ DENY /.test(line)) n++;
  }
  return n;
}
