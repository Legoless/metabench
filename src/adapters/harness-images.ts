// The composed "agent" image: the benchmark's agent-stage image with the agent
// CLI layered on top, for the container path (the macOS-native host binary can't
// run inside a Linux container). Layering the CLI here is the ONLY thing that
// separates the agent container (solves the problem, WITH the benchmark
// toolchain) from the judge container (the same agent-stage image, no CLI, runs
// the grading code).
import { agentImageTag, buildGeneratedImage, buildImage, type DockerImageIdentity } from "../runner/docker.js";
import { nodeDistInstallDockerfileLines } from "../util/node-dist.js";
import { loadHarnessProfileSync } from "./user-harness.js";

export type HarnessImageKey = "antigravity" | "claude-code" | "codex" | "grok" | "kimicode" | "musecode" | "opencode";

// Shared bootstrap for composed agent images: ensure node/npm + CA certs exist
// (needed by many benchmark workspaces and by npm-installed CLIs). Apt-only
// fallback when the benchmark base lacks them.
function agentRuntimeBootstrap(minNode?: { major: number; minor: number }): string[] {
  const nodeVersionCheck = minNode
    ? [
        `  if [ "$need_node" = 0 ] && ! node -e 'const [major,minor]=process.versions.node.split(".").map(Number); process.exit(major>${minNode.major}||(major===${minNode.major}&&minor>=${minNode.minor})?0:1)'; then need_node=1; fi; \\`,
      ]
    : [];
  return [
    "RUN set -eux; \\",
    "  need_node=0; \\",
    "  need_certs=1; \\",
    "  command -v node >/dev/null 2>&1 && command -v npm >/dev/null 2>&1 || need_node=1; \\",
    ...nodeVersionCheck,
    "  if [ -n \"${SSL_CERT_FILE:-}\" ] && [ -s \"$SSL_CERT_FILE\" ]; then need_certs=0; fi; \\",
    "  for ca_file in /etc/ssl/certs/ca-certificates.crt /etc/pki/tls/certs/ca-bundle.crt /etc/ssl/ca-bundle.pem /etc/pki/tls/cacert.pem /etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem; do \\",
    "    if [ -s \"$ca_file\" ]; then need_certs=0; break; fi; \\",
    "  done; \\",
    "  if [ \"$need_node\" = 1 ] || [ \"$need_certs\" = 1 ]; then \\",
    "    if ! command -v apt-get >/dev/null 2>&1; then \\",
    "      echo 'metabench: composed agent image needs node, npm, and a CA bundle; missing dependencies require an apt-based benchmark base image' >&2; \\",
    "      exit 1; \\",
    "    fi; \\",
    "    apt-get update; \\",
    "    apt-get install -y --no-install-recommends ca-certificates; \\",
    "    if [ \"$need_node\" = 1 ]; then \\",
    "      apt-get install -y --no-install-recommends curl ca-certificates coreutils; \\",
    ...nodeDistInstallDockerfileLines("      "),
    "    fi; \\",
    "    rm -rf /var/lib/apt/lists/*; \\",
    "  fi; \\",
  ];
}

// Layer the agent CLI onto the benchmark's agent-stage image (passed as
// BASE_IMAGE). Node/npm and the system CA bundle are bootstrapped only when the
// base image lacks them, so benchmark authors don't have to ship agent-runtime
// dependencies. That fallback needs an apt-based base. `${BASE_IMAGE}` / `${CLI_VERSION}`
// are literal Docker ARG refs (plain strings, not template literals), pinnable via
// build-args; CLI_VERSION defaults to latest and is recorded in provenance.
// The layer installs the CLI plus any missing runtime prerequisites — no
// WORKDIR/workspace setup. Metabench copies the per-repeat workspace into a
// throwaway runtime image and runs the CLI at /workspace (see launch.ts).
function dockerfile(pkg: string, minNode?: { major: number; minor: number }): string {
  return (
    [
      "# syntax=docker/dockerfile:1",
      "ARG BASE_IMAGE=node:22-slim",
      "FROM ${BASE_IMAGE}",
      "ARG CLI_VERSION=latest",
      ...agentRuntimeBootstrap(minNode),
      "  npm i -g " + pkg + "@${CLI_VERSION}",
    ].join("\n") + "\n"
  );
}

// Sentinel for a Grok pin whose digest has not been recorded yet. The image
// refuses to download or run the binary while an entry still holds it.
export const UNPINNED_SHA256_PLACEHOLDER =
  "UNPINNED_SHA256_PLACEHOLDER_REPLACE_WITH_64_HEX_DIGEST";

// Pinned Grok CLI builds. The URL is derived from the version and platform.
// The CLI is not on a package registry, and 1.x has no published checksums (2.x
// has a .sha256 file next to each build), so each digest is the sha256 of the
// artifact itself; x.ai/cli and the GCS fallback serve the same object. It is
// checked before install and `grok --version`.
const GROK_PINNED_SHA256: Record<string, Record<"linux-x86_64" | "linux-aarch64", string>> = {
  "1.0.46": {
    "linux-x86_64": "41626a53292324140b92556b9d42ff5542e3dcd04aff85eafb8689dd4adb44fc",
    "linux-aarch64": "45b0943e736f00a249b9cf02af2be9e0749d97c09a6f55cfcf3029a1a836f23e",
  },
  "2.0.31": {
    "linux-x86_64": "096dcc26c625c745dc045761b5ca3025c2c95b954f049af1de4b4af6ec6287fc",
    "linux-aarch64": "a862c2ddf80a818b03730a5077725f46fbe5cc1d1869e0194ceececde086ffc1",
  },
};

// Grok ships a native binary (not an npm package). Only an in-repo sha256 pin
// is installed; the digest is verified before the binary is made executable.
function grokDockerfile(): string {
  const pins = Object.entries(GROK_PINNED_SHA256).flatMap(([version, platforms]) =>
    Object.entries(platforms).map(([plat, sha256]) => `    ${plat}:${version}) sha256=${sha256} ;; \\`),
  );
  return (
    [
      "# syntax=docker/dockerfile:1",
      "ARG BASE_IMAGE=node:22-slim",
      "FROM ${BASE_IMAGE}",
      "ARG CLI_VERSION=latest",
      ...agentRuntimeBootstrap(),
      "  if ! command -v curl >/dev/null 2>&1 || ! command -v sha256sum >/dev/null 2>&1; then \\",
      "    command -v apt-get >/dev/null 2>&1 || { \\",
      "      echo 'metabench: composed agent image needs curl and sha256sum to install the grok CLI' >&2; \\",
      "      exit 1; \\",
      "    }; \\",
      "    apt-get update; \\",
      "    apt-get install -y --no-install-recommends curl ca-certificates coreutils; \\",
      "    rm -rf /var/lib/apt/lists/*; \\",
      "  fi; \\",
      "  arch=$(uname -m); \\",
      "  case \"$arch\" in \\",
      "    x86_64|amd64) plat=linux-x86_64 ;; \\",
      "    aarch64|arm64) plat=linux-aarch64 ;; \\",
      "    *) echo \"metabench: unsupported architecture for grok CLI: $arch\" >&2; exit 1 ;; \\",
      "  esac; \\",
      "  version=\"$CLI_VERSION\"; \\",
      "  case \"$plat:$version\" in \\",
      ...pins,
      "    *) echo \"metabench: no in-repo sha256 pin for grok CLI $version ($plat); refusing to download\" >&2; exit 1 ;; \\",
      "  esac; \\",
      `  case "$sha256" in ${UNPINNED_SHA256_PLACEHOLDER}) echo "metabench: grok CLI sha256 for $version ($plat) is an unpinned placeholder; refusing to download or run it" >&2; exit 1 ;; esac; \\`,
      "  printf '%s' \"$sha256\" | grep -Eq '^[0-9a-f]{64}$' || { echo \"metabench: grok CLI sha256 is not 64 hex\" >&2; exit 1; }; \\",
      // 2.x (the "unified" CLI) is published under another path and file name.
      "  case \"$version\" in \\",
      "    1.*) object=\"grok-${version}-${plat}\" ;; \\",
      "    *) object=\"unified/agent-host-${version}-${plat}\" ;; \\",
      "  esac; \\",
      "  url=\"https://x.ai/cli/${object}\"; \\",
      "  fallback=\"https://storage.googleapis.com/grok-build-public-artifacts/cli/${object}\"; \\",
      "  tmp=$(mktemp); \\",
      "  curl -fsSL -o \"$tmp\" \"$url\" || curl -fsSL -o \"$tmp\" \"$fallback\"; \\",
      "  echo \"$sha256  $tmp\" | sha256sum -c -; \\",
      "  install -o root -g root -m 0755 \"$tmp\" /usr/local/bin/grok; \\",
      "  rm -f \"$tmp\"; \\",
      "  /usr/local/bin/grok --version",
    ].join("\n") + "\n"
  );
}

// Muse Code also ships a native static binary. Resolve the release (the
// muse-stable channel for "latest"), read its manifest for this platform's
// artifact and sha256, and refuse a download whose digest does not match.
// Node (guaranteed by the runtime bootstrap) parses the JSON manifests.
function musecodeDockerfile(): string {
  const versionPattern = "/^[0-9]+[.][0-9]+[.][0-9]+-R[0-9]+([.][0-9]+)?$/";
  return (
    [
      "# syntax=docker/dockerfile:1",
      "ARG BASE_IMAGE=node:22-slim",
      "FROM ${BASE_IMAGE}",
      "ARG CLI_VERSION=latest",
      ...agentRuntimeBootstrap(),
      "  if ! command -v curl >/dev/null 2>&1 || ! command -v sha256sum >/dev/null 2>&1; then \\",
      "    command -v apt-get >/dev/null 2>&1 || { \\",
      "      echo 'metabench: composed agent image needs curl and sha256sum to install the muse CLI' >&2; \\",
      "      exit 1; \\",
      "    }; \\",
      "    apt-get update; \\",
      "    apt-get install -y --no-install-recommends curl ca-certificates coreutils; \\",
      "    rm -rf /var/lib/apt/lists/*; \\",
      "  fi; \\",
      "  arch=$(uname -m); \\",
      "  case \"$arch\" in \\",
      "    x86_64|amd64) plat=x86_linux ;; \\",
      "    aarch64|arm64) plat=aarch64_linux ;; \\",
      "    *) echo \"metabench: unsupported architecture for muse CLI: $arch\" >&2; exit 1 ;; \\",
      "  esac; \\",
      "  version=\"$CLI_VERSION\"; \\",
      "  if [ \"$version\" = \"latest\" ]; then \\",
      "    version=$(curl -fsSL https://api.meta.ai/muse-code/channels/muse-stable | " +
        "node -e 'let s=\"\";process.stdin.on(\"data\",(d)=>s+=d).on(\"end\",()=>process.stdout.write(String(JSON.parse(s).version)))'); \\",
      "  fi; \\",
      `  node -e 'process.exit(${versionPattern}.test(process.argv[1])?0:1)' "$version" || { \\`,
      "    echo \"metabench: invalid muse CLI version: $version\" >&2; \\",
      "    exit 1; \\",
      "  }; \\",
      "  artifact=$(curl -fsSL \"https://lookaside.facebook.com/lookaside/muse/download/?channel=muse&version=${version}&file=manifest.json\" | " +
        "node -e 'let s=\"\";process.stdin.on(\"data\",(d)=>s+=d).on(\"end\",()=>{" +
        "const m=JSON.parse(s);const a=m.artifacts&&m.artifacts[process.argv[2]];" +
        "if(m.version!==process.argv[1]){console.error(\"metabench: muse manifest version \"+m.version+\" does not match \"+process.argv[1]);process.exit(1)}" +
        "if(m.checksum_algorithm!==\"sha256\"||!a||!/^https:[/][/]/.test(a.url)||!/^[0-9a-f]{64}$/.test(a.checksum)){console.error(\"metabench: muse manifest has no sha256 artifact for \"+process.argv[2]);process.exit(1)}" +
        "process.stdout.write(a.url+\" \"+a.checksum)})' \"$version\" \"$plat\"); \\",
      "  url=${artifact% *}; \\",
      "  sha256=${artifact##* }; \\",
      "  curl -fsSL -o /usr/local/bin/muse.download \"$url\"; \\",
      "  echo \"$sha256  /usr/local/bin/muse.download\" | sha256sum -c -; \\",
      "  chmod 0755 /usr/local/bin/muse.download; \\",
      "  mv /usr/local/bin/muse.download /usr/local/bin/muse; \\",
      "  /usr/local/bin/muse --version",
    ].join("\n") + "\n"
  );
}

// Published Antigravity CLI (agy) Linux tarballs, keyed by version and platform.
// The auto-updater manifest only ever names the latest release, so the bundled
// pin carries its own URL and sha512.
const ANTIGRAVITY_PINNED_ARTIFACTS: Record<string, Record<"linux_amd64" | "linux_arm64", { url: string; sha512: string }>> = {
  // 1.5.8 added Carbon and Hydrogen to the API-key catalog. 1.5.10 waits out
  // rate limits for up to 4 minutes and silent thinking for up to 10 minutes.
  // 1.5.11 is the current release (2026-11-18). The updater manifest only names
  // latest, so the pin keeps a cloud build reproducible after the next release.
  "1.5.11": {
    linux_amd64: {
      url: "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.11-6132547114106880/linux-x64/cli_linux_x64.tar.gz",
      sha512: "dad3c015e8964fcdc1639b13b7152f4cb84cb1bde385707e2bcdf095d6f1831f4f6521199aec499cc052f9e99906b7fdbc52c273df064d5cb7c84b068ba3ce50",
    },
    linux_arm64: {
      url: "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.11-6132547114106880/linux-arm/cli_linux_arm64.tar.gz",
      sha512: "5f703c88e01851061c87c07b1a4ca54c1f5a6826ffada9fb005974a099e9a552ddb1f9ba2fe1194e2829803482c86084babf8cf91530a528bc7f659613600585",
    },
  },
};

// Google's Antigravity CLI ships a native binary in a tarball. A pinned version
// uses the URL and sha512 above; any other version (or "latest") reads the
// auto-updater manifest for this platform, which must name that version. The
// binary is installed root-owned in a read-only dir, so it cannot self-update.
function antigravityDockerfile(): string {
  const versionPattern = "/^[0-9]+[.][0-9]+[.][0-9]+$/";
  const pinned = Object.entries(ANTIGRAVITY_PINNED_ARTIFACTS).flatMap(([version, platforms]) =>
    Object.entries(platforms).map(([plat, { url, sha512 }]) =>
      `    ${plat}:${version}) url=${url}; sha512=${sha512} ;; \\`,
    ),
  );
  return (
    [
      "# syntax=docker/dockerfile:1",
      "ARG BASE_IMAGE=node:22-slim",
      "FROM ${BASE_IMAGE}",
      "ARG CLI_VERSION=latest",
      ...agentRuntimeBootstrap(),
      "  if ! command -v curl >/dev/null 2>&1 || ! command -v sha512sum >/dev/null 2>&1 || ! command -v tar >/dev/null 2>&1; then \\",
      "    command -v apt-get >/dev/null 2>&1 || { \\",
      "      echo 'metabench: composed agent image needs curl, sha512sum and tar to install the agy CLI' >&2; \\",
      "      exit 1; \\",
      "    }; \\",
      "    apt-get update; \\",
      "    apt-get install -y --no-install-recommends curl ca-certificates coreutils tar; \\",
      "    rm -rf /var/lib/apt/lists/*; \\",
      "  fi; \\",
      "  arch=$(uname -m); \\",
      "  case \"$arch\" in \\",
      "    x86_64|amd64) plat=linux_amd64 ;; \\",
      "    aarch64|arm64) plat=linux_arm64 ;; \\",
      "    *) echo \"metabench: unsupported architecture for agy CLI: $arch\" >&2; exit 1 ;; \\",
      "  esac; \\",
      "  version=\"$CLI_VERSION\"; \\",
      "  if [ \"$version\" != \"latest\" ]; then \\",
      `    node -e 'process.exit(${versionPattern}.test(process.argv[1])?0:1)' "$version" || { \\`,
      "      echo \"metabench: invalid agy CLI version: $version\" >&2; \\",
      "      exit 1; \\",
      "    }; \\",
      "  fi; \\",
      "  case \"$plat:$version\" in \\",
      ...pinned,
      "    *) \\",
      "      artifact=$(curl -fsSL \"https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/${plat}.json\" | " +
        "node -e 'let s=\"\";process.stdin.on(\"data\",(d)=>s+=d).on(\"end\",()=>{" +
        "const m=JSON.parse(s);const want=process.argv[1];" +
        `if(!${versionPattern}.test(String(m.version))||(want!==\"latest\"&&m.version!==want)){console.error(\"metabench: agy manifest version \"+m.version+\" does not match \"+want);process.exit(1)}` +
        "if(!/^https:[/][/]/.test(m.url)||!/^[0-9a-f]{128}$/.test(m.sha512)){console.error(\"metabench: agy manifest has no sha512 artifact\");process.exit(1)}" +
        "process.stdout.write(m.url+\" \"+m.sha512)})' \"$version\"); \\",
      "      url=${artifact% *}; \\",
      "      sha512=${artifact##* } ;; \\",
      "  esac; \\",
      "  tmp=$(mktemp -d); \\",
      "  curl -fsSL -o \"$tmp/agy.tar.gz\" \"$url\"; \\",
      "  echo \"$sha512  $tmp/agy.tar.gz\" | sha512sum -c -; \\",
      "  tar -xzf \"$tmp/agy.tar.gz\" -C \"$tmp\" antigravity; \\",
      "  install -o root -g root -m 0755 \"$tmp/antigravity\" /usr/local/bin/agy; \\",
      "  rm -rf \"$tmp\"; \\",
      "  AGY_CLI_DISABLE_AUTO_UPDATE=true /usr/local/bin/agy --version",
    ].join("\n") + "\n"
  );
}

function requireAptCommand(dockerfileText: string, command: string, aptPackage: string): string {
  return dockerfileText + [
    `RUN if ! command -v ${command} >/dev/null 2>&1; then \\`,
    "      command -v apt-get >/dev/null 2>&1 || { \\",
    `        echo 'metabench: composed agent image needs ${command}; install ${aptPackage} in a non-apt benchmark base image' >&2; \\`,
    "        exit 1; \\",
    "      }; \\",
    "      apt-get update; \\",
    `      apt-get install -y --no-install-recommends ${aptPackage}; \\`,
    "      rm -rf /var/lib/apt/lists/*; \\",
    "    fi",
  ].join("\n") + "\n";
}

// The install layer for each CLI (npm package, or native binary for antigravity/grok/musecode).
export const HARNESS_DOCKERFILES: Record<HarnessImageKey, string> = {
  antigravity: antigravityDockerfile(),
  "claude-code": dockerfile("@anthropic-ai/claude-code"),
  codex: dockerfile("@openai/codex"),
  grok: grokDockerfile(),
  // Kimi 0.27 requires Node >=22.19 and otherwise downloads ripgrep lazily from
  // code.kimi.com. Install it in the composed image so Grep/Glob work without
  // broadening the runtime model-API allowlist.
  kimicode: requireAptCommand(
    dockerfile("@moonshot-ai/kimi-code", { major: 22, minor: 19 }),
    "rg",
    "ripgrep",
  ),
  musecode: musecodeDockerfile(),
  opencode: dockerfile("@opencode/cli"),
};

// Pin the CLI version (build-arg CLI_VERSION) for reproducibility.
const VERSION_ENV: Record<HarnessImageKey, string> = {
  antigravity: "METABENCH_ANTIGRAVITY_HARNESS_VERSION",
  "claude-code": "METABENCH_CLAUDE_HARNESS_VERSION",
  codex: "METABENCH_CODEX_HARNESS_VERSION",
  grok: "METABENCH_GROK_HARNESS_VERSION",
  kimicode: "METABENCH_KIMICODE_HARNESS_VERSION",
  musecode: "METABENCH_MUSECODE_HARNESS_VERSION",
  opencode: "METABENCH_OPENCODE_HARNESS_VERSION",
};

// Locked CLI versions for the built-in harnesses. Bump these manually to upgrade
// a bundled harness. The pin is baked into the composed agent image (build-arg
// CLI_VERSION) AND recorded as the harness version in run provenance — so the
// version is known without ever running a `<cli> --version` probe container.
export const HARNESS_CLI_VERSION: Record<HarnessImageKey, string> = {
  antigravity: "1.5.11",
  "claude-code": "2.1.291",
  codex: "0.160.1",
  grok: "1.0.46",
  kimicode: "2.1.1",
  musecode: "1.4.6-R6000.1",
  opencode: "2.0.32",
};

// The CLI version the composed image is built with and recorded for provenance,
// in precedence order: the METABENCH_*_HARNESS_VERSION env override, then the
// harness profile's `version` (e.g. harnesses/codex/harness.json), then the locked
// pin above (the fallback for harnesses without a profile field).
export function resolveHarnessCliVersion(harness: string, env: NodeJS.ProcessEnv): string {
  const profile = loadHarnessProfileSync(harness, env);
  const profileVersion = profile?.manifest.version?.trim();
  // A custom harness ships its own image, so there is no npm CLI pin to fall back
  // to — the profile's declared version is the recorded provenance ("custom" if
  // unset). No METABENCH_*_HARNESS_VERSION override applies.
  if (profile?.manifest.type === "custom") return profileVersion || "custom";
  const key = harnessImageKey(harness);
  const override = env[VERSION_ENV[key]]?.trim();
  if (override) return override;
  return profileVersion || HARNESS_CLI_VERSION[key];
}

// Whether a custom harness's bundled Dockerfile actually composes ON the benchmark
// image: it must declare `ARG BASE_IMAGE` and its FINAL build stage must be
// `FROM ${BASE_IMAGE}`. `docker build` (no --target) produces the last stage, so a
// multi-stage Dockerfile that references BASE_IMAGE only in an earlier stage — or
// ends on some other base — would silently break the "agent image == judge image
// plus the CLI layer" invariant. Comments are ignored; the `(?=\s|$)` boundary
// stops `${BASE_IMAGE_FOO}` from matching. Used by `harness validate`.
export function customDockerfileLayersOnBaseImage(text: string): boolean {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("#"));
  const declaresArg = lines.some((l) => /^ARG\s+BASE_IMAGE(?:\s|=|$)/i.test(l));
  const fromLines = lines.filter((l) => /^FROM\s+/i.test(l));
  if (!declaresArg || fromLines.length === 0) return false;
  const finalFrom = fromLines[fromLines.length - 1]!;
  return /^FROM\s+(?:--platform=\S+\s+)?\$\{?BASE_IMAGE\}?(?=\s|$)/i.test(finalFrom);
}

// Map a harness name (incl. variants like "claude-code-ruflo") to its image key.
export function harnessImageKey(harness: string): HarnessImageKey {
  const key = harnessImageKeyMaybe(harness);
  if (key) return key;
  throw new Error(`[metabench] no harness image is defined for harness "${harness}"`);
}

export function harnessImageKeyMaybe(harness: string): HarnessImageKey | undefined {
  const profile = loadHarnessProfileSync(harness);
  // A custom harness has no embedded per-CLI Dockerfile — it ships its own — so it
  // maps to no HarnessImageKey; callers must handle custom before keying on this.
  if (profile) return profile.manifest.type === "custom" ? undefined : profile.manifest.type;
  if (harness.startsWith("antigravity")) return "antigravity";
  if (harness.startsWith("claude-code")) return "claude-code";
  if (harness.startsWith("codex")) return "codex";
  if (harness.startsWith("grok")) return "grok";
  if (harness.startsWith("kimicode")) return "kimicode";
  if (harness.startsWith("musecode")) return "musecode";
  if (harness.startsWith("opencode")) return "opencode";
  return undefined;
}

// The CLI behind a harness name, recorded in run.json as harness.type so consumers
// group runs by CLI, not by profile name (claude-code-xhigh is claude-code).
export function harnessCliType(harness: string): HarnessImageKey | "custom" | undefined {
  if (loadHarnessProfileSync(harness)?.manifest.type === "custom") return "custom";
  return harnessImageKeyMaybe(harness);
}

// Build the composed agent image — the benchmark's answer-free agent-stage image
// (`baseImage`) with the harness CLI layered on top (Docker layer cache makes
// repeats cheap). Returns the resolved identity for provenance.
// Pure: the composed agent Dockerfile for a CLI + profile. Kept side-effect free
// so the package decisions are unit-testable without Docker.
//
// Plugin setup shells out to `git clone` for every declared marketplace, and most
// benchmark base images (debian:bookworm-slim, node:*-slim) ship no git. Without
// it the CLI fails with an opaque stream error, the plugin never installs, and
// the harness silently scores zero on every benchmark — it looks like a bad
// model rather than a missing package. Added only for profiles that declare a
// marketplace, so a plain claude-code run keeps the exact environment it had.
export function composedAgentDockerfile(
  key: HarnessImageKey,
  manifest?: { marketplaces?: string[] },
): string {
  const base = HARNESS_DOCKERFILES[key];
  return (manifest?.marketplaces?.length ?? 0) > 0 ? requireAptCommand(base, "git", "git") : base;
}

export async function ensureComposedAgentImage(
  harness: string,
  baseImage: DockerImageIdentity,
  env: NodeJS.ProcessEnv,
  benchmarkSlug: string,
): Promise<DockerImageIdentity> {
  if (!benchmarkSlug) {
    throw new Error("ensureComposedAgentImage requires a benchmark slug for the agent image name");
  }
  // A custom harness composes FROM its own bundled Dockerfile (build context = the
  // profile dir, so the Dockerfile can COPY bundled files). BASE_IMAGE is still the
  // answer-free benchmark image, so the agent image layers on the benchmark
  // toolchain exactly like the built-in CLIs — the Dockerfile must FROM ${BASE_IMAGE}.
  const profile = loadHarnessProfileSync(harness, env);
  if (profile?.manifest.type === "custom") {
    const dockerfileRel = profile.manifest.dockerfile ?? "Dockerfile";
    const cliVersion = resolveHarnessCliVersion(harness, env);
    return buildImage(profile.profileDir, dockerfileRel, agentImageTag(harness, benchmarkSlug), {
      BASE_IMAGE: baseImage.ref,
      // Custom Dockerfiles that pin a CLI declare ARG CLI_VERSION. The profile
      // version is that pin; Docker ignores the arg when the Dockerfile does not.
      ...(cliVersion && cliVersion !== "custom" ? { CLI_VERSION: cliVersion } : {}),
    });
  }
  const key = harnessImageKey(harness);
  const dockerfileText = composedAgentDockerfile(key, profile?.manifest);
  // BASE_IMAGE is the answer-free benchmark image; CLI_VERSION is the locked pin
  // (or its env override) so the composed agent image is reproducible.
  const buildArgs: Record<string, string> = {
    BASE_IMAGE: baseImage.ref,
    CLI_VERSION: resolveHarnessCliVersion(harness, env),
  };
  // metabench-agent-<harness>-<benchmark>: one agent image per harness per
  // benchmark. A matrix run gives each harness its own agent image layered over
  // the single shared benchmark image (which never carries a CLI).
  return buildGeneratedImage(dockerfileText, agentImageTag(harness, benchmarkSlug), buildArgs);
}
