// The composed "agent" image: the benchmark's agent-stage image with the agent
// CLI layered on top, for the airtight container path (the macOS-native host
// binary can't run inside a Linux container). Layering the CLI here is the ONLY
// thing that separates the agent container (solves the problem, WITH the benchmark
// toolchain) from the judge container (the same agent-stage image, no CLI, runs
// the grading code). The Dockerfile content is embedded as a string (like the
// proxy source) so it works under both the node-on-dist and the `bun build
// --compile` single-binary distributions. Operators can pin/replace the whole
// image via env, which bypasses composition.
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

// Layer the agent CLI onto the benchmark's agent-stage image (passed as
// BASE_IMAGE). Node is bootstrapped from NodeSource only when the base image lacks
// it, so benchmark authors don't have to ship Node just to host an agent;
// git/python3/ca-certificates are ensured for CLIs that shell out. The base must
// be apt-based (Debian/Ubuntu) or already provide node + the CLI — a non-apt base
// fails the build with an actionable message. `${BASE_IMAGE}` / `${CLI_VERSION}`
// are literal Docker ARG refs (plain strings, not template literals), pinnable via
// build-args; CLI_VERSION defaults to latest and is recorded in provenance.
function dockerfile(pkg: string): string {
  return (
    [
      "# syntax=docker/dockerfile:1",
      "ARG BASE_IMAGE=node:22-slim",
      "FROM ${BASE_IMAGE}",
      "ARG CLI_VERSION=latest",
      "RUN set -eux; \\",
      "  if ! command -v apt-get >/dev/null 2>&1; then \\",
      "    echo 'metabench: composed agent image needs an apt-based benchmark base image (or one that preinstalls node + the agent CLI)' >&2; \\",
      "    exit 1; \\",
      "  fi; \\",
      "  apt-get update; \\",
      "  apt-get install -y --no-install-recommends ca-certificates git python3 curl; \\",
      "  if ! command -v node >/dev/null 2>&1; then \\",
      "    curl -fsSL https://deb.nodesource.com/setup_22.x | bash -; \\",
      "    apt-get install -y --no-install-recommends nodejs; \\",
      "  fi; \\",
      "  npm i -g " + pkg + "@${CLI_VERSION}; \\",
      "  rm -rf /var/lib/apt/lists/*",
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

// Build the composed agent image — the benchmark's answer-free agent-stage image
// (`baseImage`) with the harness CLI layered on top (Docker layer cache makes
// repeats cheap) — or resolve an operator-supplied override that bypasses
// composition entirely. Returns the resolved identity for provenance.
export async function ensureComposedAgentImage(
  harness: string,
  baseImage: DockerImageIdentity,
  env: NodeJS.ProcessEnv,
): Promise<DockerImageIdentity> {
  const key = harnessImageKey(harness);
  // An explicit image override is a prebuilt agent image; it is NOT composed from
  // the benchmark (so it won't carry the benchmark toolchain) — an operator escape
  // hatch, not the default path.
  const override = env[IMAGE_ENV[key]]?.trim();
  if (override) return resolveExternalImage(override);
  const dir = join(tmpdir(), `metabench-agent-img-${key}`);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "Dockerfile"), HARNESS_DOCKERFILES[key], "utf8");
  // BASE_IMAGE is always the benchmark agent-stage image; CLI_VERSION is pinnable.
  const buildArgs: Record<string, string> = { BASE_IMAGE: baseImage.ref };
  const version = env[VERSION_ENV[key]]?.trim();
  if (version) buildArgs.CLI_VERSION = version;
  // Tag keyed by the base image id so a changed benchmark image rebuilds and
  // distinct benchmarks never clobber each other's composed tag in a matrix run.
  const baseTag = baseImage.id.replace(/^sha256:/, "").slice(0, 12);
  return buildImage(dir, "Dockerfile", `metabench-agent-${key}-${baseTag}:latest`, buildArgs);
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
