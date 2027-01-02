import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { NODE_DIST_SHA256, NODE_DIST_VERSION } from "../util/node-dist.js";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  composedAgentDockerfile,
  HARNESS_CLI_VERSION,
  HARNESS_DOCKERFILES,
  harnessCliType,
  harnessImageKeyMaybe,
  resolveHarnessCliVersion,
  type HarnessImageKey,
} from "../adapters/harness-images.js";
import { agentImageTag, benchmarkImageTag, slugifyImageComponent } from "../runner/docker.js";
import { loadHarnessProfileSync } from "../adapters/user-harness.js";

// The composed agent image LAYERS the CLI onto the benchmark's agent-stage image
// (BASE_IMAGE), so these are the invariants that keep the agent container equal to
// the judge container except for the CLI layer.
const NPM_PKG: Partial<Record<HarnessImageKey, string>> = {
  "claude-code": "@anthropic-ai/claude-code",
  codex: "@openai/codex",
  kimicode: "@moonshot-ai/kimi-code",
  opencode: "@opencode/cli",
};

const ALL_KEYS = Object.keys(HARNESS_CLI_VERSION) as HarnessImageKey[];

for (const key of ALL_KEYS) {
  test(`${key} composed Dockerfile layers the CLI onto the benchmark base image`, () => {
    const df = HARNESS_DOCKERFILES[key];
    // Composed FROM the benchmark's agent-stage image, not a fixed generic base.
    assert.match(df, /^# syntax=docker\/dockerfile:1/);
    assert.match(df, /ARG BASE_IMAGE=/);
    assert.match(df, /FROM \$\{BASE_IMAGE\}/);
    // The CLI is installed as a thin overlay layer, version pinnable via build-arg.
    if (key === "grok") {
      assert.match(df, /x\.ai\/cli\/\$\{object\}/);
      assert.match(df, /\/usr\/local\/bin\/grok/);
      assert.doesNotMatch(df, /npm i -g/);
    } else if (key === "musecode") {
      assert.match(df, /version="\$CLI_VERSION"/);
      assert.match(df, /\/usr\/local\/bin\/muse/);
      assert.doesNotMatch(df, /npm i -g/);
    } else if (key === "antigravity") {
      assert.match(df, /version="\$CLI_VERSION"/);
      assert.match(df, /\/usr\/local\/bin\/agy/);
      assert.doesNotMatch(df, /npm i -g/);
    } else {
      assert.ok(
        df.includes(`npm i -g ${NPM_PKG[key]}@\${CLI_VERSION}`),
        `expected npm global install of ${NPM_PKG[key]} pinned to CLI_VERSION`,
      );
    }
    // The harness layer does not own /workspace or the working dir: the launcher
    // copies the workspace into a runtime image and sets `-w /workspace`.
    assert.doesNotMatch(df, /WORKDIR/);
    assert.doesNotMatch(df, /workspace/);
  });

  test(`${key} composed Dockerfile bootstraps agent runtime dependencies only when absent`, () => {
    const df = HARNESS_DOCKERFILES[key];
    // Node/npm and system CA certificates are checked before the conditional apt layer.
    assert.match(df, /command -v node/);
    assert.match(df, /command -v npm/);
    assert.match(df, /ca-certificates\.crt/);
    assert.match(df, /SSL_CERT_FILE/);
    assert.match(df, /ca-bundle\.crt/);
    assert.match(df, /node_ver=24\.24\.0/);
    assert.match(df, /nodejs\.org\/dist\/v\$\{node_ver\}/);
    assert.match(df, /sha256sum -c -/);
    assert.match(df, /command -v apt-get/);
    assert.ok(df.indexOf("command -v apt-get") > df.indexOf("command -v node"));
    assert.ok(df.indexOf("command -v apt-get") > df.indexOf("ca-certificates.crt"));
    assert.match(df, /needs node, npm, and a CA bundle/);
    assert.doesNotMatch(df, /\bgit\b|\bpython3\b/);
  });
}

test("harnessImageKeyMaybe maps harness names and variants to an image key", () => {
  assert.equal(harnessImageKeyMaybe("antigravity"), "antigravity");
  assert.equal(harnessImageKeyMaybe("antigravity-low"), "antigravity");
  assert.equal(harnessImageKeyMaybe("claude-code"), "claude-code");
  assert.equal(harnessImageKeyMaybe("claude-code-ruflo"), "claude-code");
  assert.equal(harnessImageKeyMaybe("codex"), "codex");
  assert.equal(harnessImageKeyMaybe("grok"), "grok");
  assert.equal(harnessImageKeyMaybe("kimicode"), "kimicode");
  assert.equal(harnessImageKeyMaybe("musecode"), "musecode");
  assert.equal(harnessImageKeyMaybe("musecode-max"), "musecode");
  assert.equal(harnessImageKeyMaybe("opencode"), "opencode");
  assert.equal(harnessImageKeyMaybe("deepseek"), undefined, "the DeepSeek bundle supplies its own Dockerfile");
  assert.equal(harnessImageKeyMaybe("echo"), undefined);
  assert.equal(harnessImageKeyMaybe("nope"), undefined);
});

test("harnessCliType records the CLI behind a profile name, not the profile name", async () => {
  const home = await mkdtemp(join(tmpdir(), "metabench-cli-type-"));
  const prior = process.env.METABENCH_HOME;
  process.env.METABENCH_HOME = home;
  try {
    await mkdir(join(home, "harnesses", "lb-opus"), { recursive: true });
    await writeFile(join(home, "harnesses", "lb-opus", "harness.json"), JSON.stringify({
      name: "lb-opus", type: "claude-code", model: "claude-opus-5-5", extraArgs: ["--effort", "xhigh"],
    }));
    assert.equal(harnessCliType("lb-opus"), "claude-code");
    assert.equal(harnessCliType("codex"), "codex");
    assert.equal(harnessCliType("cursor"), "custom");
    assert.equal(harnessCliType("deepseek"), "custom");
    assert.equal(harnessCliType("echo"), undefined);
  } finally {
    if (prior === undefined) delete process.env.METABENCH_HOME;
    else process.env.METABENCH_HOME = prior;
    await rm(home, { recursive: true, force: true });
  }
});

test("HARNESS_CLI_VERSION locks a concrete semver for every built-in harness", () => {
  for (const key of ALL_KEYS) {
    assert.match(
      HARNESS_CLI_VERSION[key],
      /^\d+\.\d+\.\d+/,
      `${key} must lock a concrete CLI version (no probe container records it)`,
    );
  }
});

test("kimicode image supplies its stricter runtime prerequisites", () => {
  const df = HARNESS_DOCKERFILES.kimicode;
  assert.match(df, /major>22\|\|\(major===22&&minor>=19\)/);
  assert.match(df, /command -v rg/);
  assert.match(df, /apt-get install -y --no-install-recommends ripgrep/);
  assert.match(df, /without broadening the runtime model-API allowlist|composed agent image needs rg/);
});

test("Node bootstrap and custom harness Dockerfiles use the checksummed Node tarball", async () => {
  const repoRoot = resolve(fileURLToPath(new URL(".", import.meta.url)), "..", "..");
  const df = HARNESS_DOCKERFILES["claude-code"];
  assert.match(df, new RegExp(`node_ver=${NODE_DIST_VERSION}`));
  assert.match(df, new RegExp(NODE_DIST_SHA256.x64));
  assert.match(df, new RegExp(NODE_DIST_SHA256.arm64));
  const verify = df.indexOf('echo "${node_sha}  /tmp/${node_tar}" | sha256sum -c -');
  const unpack = df.indexOf('tar -xzf "/tmp/${node_tar}"');
  assert.ok(verify > 0 && verify < unpack, "Node sha256 is checked before tar");
  // Root's tar would otherwise keep the archive's uid 1001 on /usr/local/{bin,lib}.
  assert.match(df, /tar -xzf "\/tmp\/\$\{node_tar\}" -C \/usr\/local --strip-components=1 --no-same-owner/);
  for (const file of ["harnesses/cursor/Dockerfile", "harnesses/deepseek/Dockerfile"]) {
    const text = await readFile(join(repoRoot, file), "utf8");
    assert.match(text, new RegExp(NODE_DIST_SHA256.x64));
    assert.match(text, new RegExp(NODE_DIST_SHA256.arm64));
    assert.match(text, /node_ver=24\.24\.0/);
    assert.match(text, /nodejs\.org\/dist\/v\$\{node_ver\}/);
    assert.doesNotMatch(text, /nodesource/);
    const fileVerify = text.indexOf("| sha256sum -c -");
    const fileTar = text.indexOf("tar -xzf");
    assert.ok(fileVerify > 0 && fileVerify < fileTar, `${file} checks sha256 before tar`);
    for (const line of text.split("\n").filter((l) => /\btar\b.*-xzf/.test(l))) {
      assert.match(line, /--no-same-owner/, `${file} extracts as root without keeping archive owners: ${line.trim()}`);
    }
  }
  const cursor = await readFile(join(repoRoot, "harnesses/cursor/Dockerfile"), "utf8");
  assert.match(cursor, /x86_64\|amd64\) plat=x64; cli_sha=[0-9a-f]{64} ;;/);
  assert.match(cursor, /aarch64\|arm64\) plat=arm64; cli_sha=[0-9a-f]{64} ;;/);
  const refuse = cursor.indexOf("unpinned placeholder; refusing to download or run it");
  const download = cursor.indexOf("downloads.cursor.com/lab/");
  const cliVerify = cursor.indexOf('echo "$cli_sha  $cli_tar" | sha256sum -c -');
  const execCli = cursor.indexOf("cursor-agent --version");
  assert.ok(refuse > 0 && refuse < download && cliVerify > download && cliVerify < execCli);
});

test("grok image verifies an in-repo sha256 before installing the native binary", () => {
  const df = HARNESS_DOCKERFILES.grok;
  assert.match(df, /linux-x86_64/);
  assert.match(df, /linux-aarch64/);
  // The locked version must carry a real digest per platform; a version bump
  // without one fails here instead of in a cloud image build.
  const version = HARNESS_CLI_VERSION.grok.replaceAll(".", "\\.");
  assert.match(df, new RegExp(`linux-x86_64:${version}\\) sha256=[0-9a-f]{64} ;;`));
  assert.match(df, new RegExp(`linux-aarch64:${version}\\) sha256=[0-9a-f]{64} ;;`));
  assert.match(df, /storage\.googleapis\.com\/grok-build-public-artifacts/);
  // 2.x is a separate artifact family and needs its own path and digests.
  assert.match(df, /linux-x86_64:2\.0\.31\) sha256=[0-9a-f]{64} ;;/);
  assert.match(df, /linux-aarch64:2\.0\.31\) sha256=[0-9a-f]{64} ;;/);
  assert.match(df, /1\.\*\) object="grok-\$\{version\}-\$\{plat\}" ;;/);
  assert.match(df, /\*\) object="unified\/agent-host-\$\{version\}-\$\{plat\}" ;;/);
  assert.match(df, /no in-repo sha256 pin for grok CLI/);
  assert.match(df, /unpinned placeholder; refusing to download or run it/);
  const refuse = df.indexOf("unpinned placeholder; refusing to download or run it");
  const curl = df.indexOf('curl -fsSL -o "$tmp"');
  const verify = df.indexOf('echo "$sha256  $tmp" | sha256sum -c -');
  const install = df.indexOf("install -o root -g root -m 0755");
  const run = df.indexOf("/usr/local/bin/grok --version");
  assert.ok(refuse > 0 && refuse < curl, "placeholder refusal runs before download");
  assert.ok(verify > curl && verify < install && install < run, "sha256 is checked before install and execution");
});

test("musecode image installs the manifest-verified native Linux binary", () => {
  const df = HARNESS_DOCKERFILES.musecode;
  // "latest" resolves through the stable channel; a pin is used verbatim.
  assert.match(df, /if \[ "\$version" = "latest" \]; then/);
  assert.match(df, /curl -fsSL https:\/\/api\.meta\.ai\/muse-code\/channels\/muse-stable \| node -e/);
  assert.match(df, /JSON\.parse\(s\)\.version/);
  // Release versions look like 1.4.6-R6000.1; anything else never reaches a URL.
  assert.ok(df.includes("/^[0-9]+[.][0-9]+[.][0-9]+-R[0-9]+([.][0-9]+)?$/"));
  assert.ok(df.indexOf("invalid muse CLI version") < df.indexOf("lookaside.facebook.com"));
  assert.ok(df.includes(
    "https://lookaside.facebook.com/lookaside/muse/download/?channel=muse&version=${version}&file=manifest.json",
  ));
  // Platform artifacts, and the manifest must describe the version requested.
  assert.match(df, /x86_64\|amd64\) plat=x86_linux/);
  assert.match(df, /aarch64\|arm64\) plat=aarch64_linux/);
  assert.match(df, /m\.version!==process\.argv\[1\]/);
  assert.match(df, /m\.checksum_algorithm!=="sha256"/);
  // The download is installed only after its sha256 matches the manifest.
  const verify = df.indexOf('echo "$sha256  /usr/local/bin/muse.download" | sha256sum -c -');
  assert.ok(verify > df.indexOf('curl -fsSL -o /usr/local/bin/muse.download "$url"'));
  assert.ok(verify < df.indexOf("chmod 0755 /usr/local/bin/muse.download"));
  assert.ok(verify < df.indexOf("mv /usr/local/bin/muse.download /usr/local/bin/muse"));
  assert.match(df, /\/usr\/local\/bin\/muse --version\n$/);
});

test("musecode records its release version as the CLI pin", () => {
  assert.equal(HARNESS_CLI_VERSION.musecode, "1.4.6-R6000.1");
  assert.equal(resolveHarnessCliVersion("musecode", {}), "1.4.6-R6000.1");
  assert.equal(
    resolveHarnessCliVersion("musecode", { METABENCH_MUSECODE_HARNESS_VERSION: "1.4.7-R6100" }),
    "1.4.7-R6100",
  );
});

test("antigravity image installs the sha512-verified native Linux binary", () => {
  const df = HARNESS_DOCKERFILES.antigravity;
  assert.match(df, /x86_64\|amd64\) plat=linux_amd64/);
  assert.match(df, /aarch64\|arm64\) plat=linux_arm64/);
  // The bundled pin carries its own artifact URL and sha512 per platform.
  assert.ok(df.includes(
    "linux_amd64:1.5.11) url=https://storage.googleapis.com/antigravity-public/antigravity-cli/" +
      "1.5.11-6132547114106880/linux-x64/cli_linux_x64.tar.gz; sha512=dad3c015e8964fcdc1639b13b7152f4c" +
      "b84cb1bde385707e2bcdf095d6f1831f4f6521199aec499cc052f9e99906b7fdbc52c273df064d5cb7c84b068ba3ce50 ;;",
  ));
  assert.ok(df.includes(
    "linux_arm64:1.5.11) url=https://storage.googleapis.com/antigravity-public/antigravity-cli/" +
      "1.5.11-6132547114106880/linux-arm/cli_linux_arm64.tar.gz; sha512=5f703c88e01851061c87c07b1a4ca54c" +
      "1f5a6826ffada9fb005974a099e9a552ddb1f9ba2fe1194e2829803482c86084babf8cf91530a528bc7f659613600585 ;;",
  ));
  // Any other version is validated before it reaches a URL, then read from the
  // auto-updater manifest, which must name that version ("latest" takes any).
  assert.ok(df.includes("/^[0-9]+[.][0-9]+[.][0-9]+$/"));
  const manifest = "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/${plat}.json";
  assert.ok(df.includes(manifest));
  assert.ok(df.indexOf("invalid agy CLI version") < df.indexOf(manifest));
  assert.match(df, /want!=="latest"&&m\.version!==want/);
  assert.match(df, /\[0-9a-f\]\{128\}/);
  // The tarball is installed only after its sha512 matches, root-owned outside
  // any user-writable dir so agy cannot self-update.
  const verify = df.indexOf('echo "$sha512  $tmp/agy.tar.gz" | sha512sum -c -');
  assert.ok(verify > df.indexOf('curl -fsSL -o "$tmp/agy.tar.gz" "$url"'));
  assert.ok(verify < df.indexOf('tar -xzf "$tmp/agy.tar.gz" -C "$tmp" antigravity'));
  assert.ok(verify < df.indexOf('install -o root -g root -m 0755 "$tmp/antigravity" /usr/local/bin/agy'));
  assert.match(df, /AGY_CLI_DISABLE_AUTO_UPDATE=true \/usr\/local\/bin\/agy --version\n$/);
});

test("antigravity records its release version as the CLI pin", () => {
  assert.equal(HARNESS_CLI_VERSION.antigravity, "1.5.11");
  assert.equal(resolveHarnessCliVersion("antigravity", {}), "1.5.11");
  assert.equal(
    resolveHarnessCliVersion("antigravity", { METABENCH_ANTIGRAVITY_HARNESS_VERSION: "1.3.5" }),
    "1.3.5",
  );
});

test("slugifyImageComponent collapses separator runs and trims boundaries", () => {
  assert.equal(slugifyImageComponent("codex"), "codex");
  assert.equal(slugifyImageComponent("claude-code-ruflo"), "claude-code-ruflo");
  assert.equal(slugifyImageComponent("codex-2."), "codex-2");
  assert.equal(slugifyImageComponent("myharness_"), "myharness");
  assert.equal(slugifyImageComponent("Weird__Name--x"), "weird-name-x");
});

test("agentImageTag stays a valid Docker reference for unusual-but-valid harness names", () => {
  // A valid repo path is lowercase alphanumerics joined by single `-`; a
  // separator run or a boundary separator is what Docker rejects.
  const validRepoTag = /^[a-z0-9]+(?:-[a-z0-9]+)*:latest$/;
  for (const name of ["codex", "claude-code-ruflo", "codex-2.", "myharness_", "Weird__Name--x"]) {
    const tag = agentImageTag(name, "mining-randomx");
    assert.match(tag, validRepoTag, `${name} -> ${tag}`);
    assert.ok(tag.endsWith("-mining-randomx:latest"));
  }
});

test("benchmarkImageTag derives metabench-benchmark-<benchmark> but honors an explicit docker.image", () => {
  assert.equal(benchmarkImageTag(undefined, "mining-randomx"), "metabench-benchmark-mining-randomx:latest");
  assert.equal(benchmarkImageTag("acme-bench:v3", "mining-randomx"), "acme-bench:v3");
});

test("resolveHarnessCliVersion: env override > profile version > locked pin", () => {
  // The built-in codex bundle declares a version; the resolver reads it.
  const codexProfile = loadHarnessProfileSync("codex");
  assert.ok(codexProfile?.manifest.version, "built-in codex bundle declares a version");
  assert.equal(resolveHarnessCliVersion("codex", {}), codexProfile.manifest.version);
  // No profile for this variant name → the locked code pin is the fallback.
  assert.equal(resolveHarnessCliVersion("claude-code-ruflo", {}), HARNESS_CLI_VERSION["claude-code"]);
  // Env override wins over profile + pin; blank/whitespace override is ignored.
  assert.equal(
    resolveHarnessCliVersion("codex", { METABENCH_CODEX_HARNESS_VERSION: "9.9.9" }),
    "9.9.9",
  );
  assert.equal(
    resolveHarnessCliVersion("opencode", { METABENCH_OPENCODE_HARNESS_VERSION: "   " }),
    HARNESS_CLI_VERSION.opencode,
  );
});

test("DeepSeek records its bundle version without borrowing a native adapter's CLI pin", () => {
  const profile = loadHarnessProfileSync("deepseek");
  assert.ok(profile?.manifest.version, "the bundled DeepSeek CLI must have a concrete version pin");
  assert.equal(resolveHarnessCliVersion("deepseek", {}), profile.manifest.version);
});

// A profile with marketplaces makes the CLI run `git clone` during plugin setup,
// but debian:bookworm-slim and node:*-slim ship no git. Without it the clone
// failed with an opaque stream error, the plugin never installed, and
// claude-code-omc scored 0 on every benchmark — indistinguishable from a weak
// model. Plain profiles must NOT gain git: the two exist to isolate the plugin's
// effect, so their environments have to stay otherwise identical.
test("git is added to the composed image only when the profile declares a marketplace", () => {
  const plain = composedAgentDockerfile("claude-code", { });
  const withMarketplace = composedAgentDockerfile("claude-code", {
    marketplaces: ["https://github.com/example/mp.git#v1.0.0"],
  });

  assert.equal(plain, HARNESS_DOCKERFILES["claude-code"]);
  assert.doesNotMatch(plain, /install -y --no-install-recommends git/);
  assert.match(withMarketplace, /command -v git/);
  assert.match(withMarketplace, /install -y --no-install-recommends git/);
  // The CLI install layer is untouched — git is layered on top of it.
  assert.ok(withMarketplace.startsWith(HARNESS_DOCKERFILES["claude-code"]));
});

test("an empty marketplace list does not pull git in", () => {
  assert.equal(
    composedAgentDockerfile("claude-code", { marketplaces: [] }),
    HARNESS_DOCKERFILES["claude-code"],
  );
  assert.equal(composedAgentDockerfile("claude-code"), HARNESS_DOCKERFILES["claude-code"]);
});

// The bundled profile is what actually broke; pin its shape so a future edit
// that drops the marketplace (or adds one to plain claude-code) is caught.
test("the bundled claude-code-omc profile requires git and plain claude-code does not", () => {
  const omc = loadHarnessProfileSync("claude-code-omc", process.env);
  const plain = loadHarnessProfileSync("claude-code", process.env);
  assert.ok((omc?.manifest.marketplaces?.length ?? 0) > 0, "omc profile lost its marketplace");
  assert.equal(plain?.manifest.marketplaces?.length ?? 0, 0);
  assert.match(composedAgentDockerfile("claude-code", omc?.manifest), /command -v git/);
  assert.doesNotMatch(composedAgentDockerfile("claude-code", plain?.manifest), /command -v git/);
});

test("bundled custom harnesses do not ship Python scripts or install Python into the agent image", async () => {
  const harnessesRoot = resolve(fileURLToPath(new URL(".", import.meta.url)), "..", "..", "harnesses");
  for (const entry of await readdir(harnessesRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const bundleDir = join(harnessesRoot, entry.name);
    const files = await readdir(bundleDir);
    assert.equal(
      files.some((f) => f.endsWith(".py")),
      false,
      `bundled harness ${entry.name} must not ship Python scripts`,
    );
    if (files.includes("Dockerfile")) {
      const df = await readFile(join(bundleDir, "Dockerfile"), "utf8");
      assert.doesNotMatch(df, /\bpython3?\b/, `bundled harness ${entry.name} Dockerfile must not install or invoke Python`);
    }
  }
});
