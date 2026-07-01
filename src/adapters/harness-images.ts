// The composed "agent" image: the benchmark's agent-stage image with the agent
// CLI layered on top, for the airtight container path (the macOS-native host
// binary can't run inside a Linux container). Layering the CLI here is the ONLY
// thing that separates the agent container (solves the problem, WITH the benchmark
// toolchain) from the judge container (the same agent-stage image, no CLI, runs
// the grading code). The Dockerfile content is embedded as a string (like the
// proxy source) so it works under both the node-on-dist and the `bun build
// --compile` single-binary distributions.
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentImageTag, buildImage, type DockerImageIdentity } from "../runner/docker.js";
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
// The layer installs ONLY the CLI — no WORKDIR/workspace setup. /workspace and the
// working directory belong to metabench: the launcher bind-mounts the workspace
// and passes `-w /workspace` on the agent container at run time (see launch.ts).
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
    ].join("\n") + "\n"
  );
}

// The npm packages that ship each CLI.
export const HARNESS_DOCKERFILES: Record<HarnessImageKey, string> = {
  "claude-code": dockerfile("@anthropic-ai/claude-code"),
  codex: dockerfile("@openai/codex"),
  opencode: dockerfile("opencode-ai"),
};

// Pin the CLI version (build-arg CLI_VERSION) for reproducibility.
const VERSION_ENV: Record<HarnessImageKey, string> = {
  "claude-code": "METABENCH_CLAUDE_HARNESS_VERSION",
  codex: "METABENCH_CODEX_HARNESS_VERSION",
  opencode: "METABENCH_OPENCODE_HARNESS_VERSION",
};

// Locked CLI versions for the built-in harnesses. Bump these manually to upgrade
// a bundled harness. The pin is baked into the composed agent image (build-arg
// CLI_VERSION) AND recorded as the harness version in run provenance — so the
// version is known without ever running a `<cli> --version` probe container.
export const HARNESS_CLI_VERSION: Record<HarnessImageKey, string> = {
  "claude-code": "2.1.197",
  codex: "0.142.5",
  opencode: "1.17.12",
};

// The CLI version the composed image is built with and recorded for provenance,
// in precedence order: the METABENCH_*_HARNESS_VERSION env override, then the
// harness profile's `version` (e.g. harnesses/codex/harness.json), then the locked
// pin above (the fallback for harnesses without a profile field).
export function resolveHarnessCliVersion(harness: string, env: NodeJS.ProcessEnv): string {
  const key = harnessImageKey(harness);
  const override = env[VERSION_ENV[key]]?.trim();
  if (override) return override;
  const profileVersion = loadHarnessProfileSync(harness, env)?.manifest.version?.trim();
  return profileVersion || HARNESS_CLI_VERSION[key];
}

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
// repeats cheap). Returns the resolved identity for provenance.
export async function ensureComposedAgentImage(
  harness: string,
  baseImage: DockerImageIdentity,
  env: NodeJS.ProcessEnv,
  benchmarkSlug: string,
): Promise<DockerImageIdentity> {
  if (!benchmarkSlug) {
    throw new Error("ensureComposedAgentImage requires a benchmark slug for the agent image name");
  }
  const key = harnessImageKey(harness);
  const dir = join(tmpdir(), `metabench-agent-img-${key}`);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "Dockerfile"), HARNESS_DOCKERFILES[key], "utf8");
  // BASE_IMAGE is the answer-free benchmark image; CLI_VERSION is the locked pin
  // (or its env override) so the composed agent image is reproducible.
  const buildArgs: Record<string, string> = {
    BASE_IMAGE: baseImage.ref,
    CLI_VERSION: resolveHarnessCliVersion(harness, env),
  };
  // metabench-agent-<harness>-<benchmark>: one agent image per harness per
  // benchmark. A matrix run gives each harness its own agent image layered over
  // the single shared benchmark image (which never carries a CLI).
  return buildImage(dir, "Dockerfile", agentImageTag(harness, benchmarkSlug), buildArgs);
}
