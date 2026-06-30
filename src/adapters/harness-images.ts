// Per-harness Linux images that hold the agent CLI, for the airtight container
// path (the macOS-native host binary can't run inside a Linux container). The
// Dockerfile content is embedded as a string (like the proxy source) so it works
// under both the node-on-dist and the `bun build --compile` single-binary
// distributions. Operators can pin/replace the image via env.
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildImage,
  resolveExternalImage,
  type DockerImageIdentity,
} from "../runner/docker.js";
import { exec } from "../util/exec.js";
import { loadHarnessProfileSync } from "./user-harness.js";

export type HarnessImageKey = "claude-code" | "codex" | "opencode";

// `${BASE_IMAGE}` / `${CLI_VERSION}` are Docker ARG references (literal here —
// these are plain strings, not template literals), pinnable via build-args for
// reproducibility (default to a moving tag + latest, recorded in provenance).
function dockerfile(pkg: string): string {
  return (
    [
      "# syntax=docker/dockerfile:1",
      "ARG BASE_IMAGE=node:22-slim",
      "FROM ${BASE_IMAGE}",
      "RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates git python3 \\",
      " && rm -rf /var/lib/apt/lists/*",
      "ARG CLI_VERSION=latest",
      "RUN npm i -g " + pkg + "@${CLI_VERSION}",
      "RUN mkdir -p /workspace",
      "WORKDIR /workspace",
    ].join("\n") + "\n"
  );
}

// The npm packages that ship each CLI. Override the whole image via env if a
// package name/registry differs.
export const HARNESS_DOCKERFILES: Record<HarnessImageKey, string> = {
  "claude-code": dockerfile("@anthropic-ai/claude-code"),
  codex: dockerfile("@openai/codex"),
  opencode: dockerfile("opencode-ai"),
};

const IMAGE_ENV: Record<HarnessImageKey, string> = {
  "claude-code": "METABENCH_CLAUDE_HARNESS_IMAGE",
  codex: "METABENCH_CODEX_HARNESS_IMAGE",
  opencode: "METABENCH_OPENCODE_HARNESS_IMAGE",
};

// Pin the CLI version (build-arg CLI_VERSION) for reproducibility.
const VERSION_ENV: Record<HarnessImageKey, string> = {
  "claude-code": "METABENCH_CLAUDE_HARNESS_VERSION",
  codex: "METABENCH_CODEX_HARNESS_VERSION",
  opencode: "METABENCH_OPENCODE_HARNESS_VERSION",
};

// Map a harness name (incl. variants like "claude-code-ruflo") to its image key.
export function harnessImageKey(harness: string): HarnessImageKey {
  const key = harnessImageKeyMaybe(harness);
  if (key) return key;
  throw new Error(`[metabench] no harness image is defined for harness "${harness}"`);
}

export function harnessImageKeyMaybe(harness: string): HarnessImageKey | undefined {
  const profile = loadHarnessProfileSync(harness);
  if (profile) return profile.manifest.type;
  if (harness.startsWith("claude-code")) return "claude-code";
  if (harness.startsWith("codex")) return "codex";
  if (harness.startsWith("opencode")) return "opencode";
  return undefined;
}

// Build the in-repo image (Docker layer cache makes repeats cheap) or resolve an
// operator-supplied override. Returns the resolved identity for provenance.
export async function ensureHarnessImage(
  harness: string,
  env: NodeJS.ProcessEnv,
): Promise<DockerImageIdentity> {
  const key = harnessImageKey(harness);
  const override = env[IMAGE_ENV[key]]?.trim();
  if (override) return resolveExternalImage(override);
  const dir = join(tmpdir(), `metabench-harness-img-${key}`);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "Dockerfile"), HARNESS_DOCKERFILES[key], "utf8");
  // Pin the CLI version and/or base image via build-args when the operator set them.
  const buildArgs: Record<string, string> = {};
  const version = env[VERSION_ENV[key]]?.trim();
  if (version) buildArgs.CLI_VERSION = version;
  const base = env.METABENCH_HARNESS_BASE_IMAGE?.trim();
  if (base) buildArgs.BASE_IMAGE = base;
  return buildImage(
    dir,
    "Dockerfile",
    `metabench-harness-${key}:latest`,
    Object.keys(buildArgs).length ? buildArgs : undefined,
  );
}

// Parse a harness `--version` line. Pure so both the host probe and the in-image
// probe share it. Mirrors each adapter's existing fallback strings.
export function parseVersionLine(harness: string, stdout: string): string {
  const lines = stdout
    .trim()
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);
  const key = harnessImageKeyMaybe(harness);
  if (key === "opencode") {
    const v = lines.length ? lines[lines.length - 1]! : "";
    return v ? `opencode ${v}` : "opencode (version unknown)";
  }
  const v = lines.length ? lines[0]! : "";
  if (key === "codex") return v || "codex-cli (version unknown)";
  return v || "claude-code-cli (version unknown)";
}

// Probe the CLI version, on the host bin (open mode) or inside the image
// (restricted mode, where the host has no Linux CLI).
export async function probeVersion(
  harness: string,
  bin: string,
  image?: DockerImageIdentity,
): Promise<string> {
  const res = image
    ? await exec("docker", ["run", "--rm", image.ref, bin, "--version"], { timeoutMs: 120_000 })
    : await exec(bin, ["--version"], { timeoutMs: 15_000 });
  return parseVersionLine(harness, res.exitCode === 0 ? res.stdout : "");
}
