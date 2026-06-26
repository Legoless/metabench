import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildDockerRunArgs,
  collectAuthEnv,
  formatDockerEnvFile,
  mergeHostEnv,
  toLaunchNetwork,
  type LaunchSpec,
} from "../adapters/launch.js";
import { harnessImageKey, parseVersionLine } from "../adapters/harness-images.js";

function flagValues(argv: string[], flag: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) if (argv[i] === flag) out.push(argv[i + 1]!);
  return out;
}

function restrictedSpec(overrides: Partial<LaunchSpec> = {}): LaunchSpec {
  return {
    bin: "claude",
    args: ["-p", "--model", "x"],
    env: { FORCE_COLOR: "0", CLAUDE_CONFIG_DIR: "/harness-config" },
    secretEnv: { ANTHROPIC_API_KEY: "sk-test" },
    workspaceDir: "/host/ws",
    network: { mode: "container", dockerNetwork: "metabench-net-abc", proxyUrl: "http://egress:8888" },
    image: { ref: "metabench-harness-claude:latest", id: "sha256:deadbeef" },
    configMounts: [{ hostDir: "/host/cfg", containerDir: "/harness-config" }],
    ...overrides,
  };
}

test("buildDockerRunArgs emits the airtight docker run flags", () => {
  const argv = buildDockerRunArgs(restrictedSpec(), "metabench-harness-fixed", "/tmp/metabench-secrets.env");

  assert.deepEqual(argv.slice(0, 5), ["run", "-i", "--rm", "--name", "metabench-harness-fixed"]);
  assert.equal(flagValues(argv, "--network")[0], "metabench-net-abc");
  if (typeof process.getuid === "function" && typeof process.getgid === "function" && process.getuid() !== 0) {
    assert.equal(flagValues(argv, "--user")[0], `${process.getuid()}:${process.getgid()}`);
  }

  const eVals = flagValues(argv, "-e");
  for (const k of ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "ALL_PROXY", "all_proxy"]) {
    assert.ok(eVals.includes(`${k}=http://egress:8888`), `missing proxy env ${k}`);
  }
  assert.ok(eVals.includes("NODE_USE_ENV_PROXY=1"));
  assert.ok(eVals.includes("NO_PROXY="), "NO_PROXY must be emptied so nothing bypasses the gateway");
  assert.ok(eVals.includes("CLAUDE_CONFIG_DIR=/harness-config"));
  assert.ok(!eVals.some((v) => v.startsWith("ANTHROPIC_API_KEY=")), "auth must not be forwarded via argv -e");
  assert.equal(flagValues(argv, "--env-file")[0], "/tmp/metabench-secrets.env");
  assert.ok(!argv.some((v) => v.includes("sk-test")), "secret value must not appear in docker argv");
  if (typeof process.getuid === "function" && process.getuid() !== 0) {
    assert.ok(eVals.includes("HOME=/tmp"), "non-root containers need a writable HOME");
  }

  const vVals = flagValues(argv, "-v");
  assert.ok(vVals.includes("/host/ws:/workspace"));
  assert.ok(vVals.includes("/host/cfg:/harness-config"));
  assert.equal(flagValues(argv, "-w")[0], "/workspace");

  // image ref, then the CLI bin + its args, at the very end.
  assert.deepEqual(argv.slice(-5), ["metabench-harness-claude:latest", "claude", "-p", "--model", "x"]);
  assert.ok(!argv.includes("--dns"), "no DNS hardening unless requested");
});

test("buildDockerRunArgs adds --dns when the network requests it", () => {
  const argv = buildDockerRunArgs(
    restrictedSpec({
      network: { mode: "container", dockerNetwork: "n", proxyUrl: "http://egress:8888", dns: "0.0.0.0" },
    }),
    "fixed",
    "/tmp/metabench-secrets.env",
  );
  assert.equal(flagValues(argv, "--dns")[0], "0.0.0.0");
});

test("buildDockerRunArgs sandbox-only (no gateway) uses the default network and no proxy", () => {
  // mode container with no dockerNetwork/proxyUrl: filesystem isolation, full internet.
  const argv = buildDockerRunArgs(
    restrictedSpec({ network: { mode: "container" } }),
    "fixed",
    "/tmp/metabench-secrets.env",
  );
  assert.ok(!argv.includes("--network"), "no --network => default bridge (internet)");
  const eVals = flagValues(argv, "-e");
  assert.ok(!eVals.some((v) => v.startsWith("HTTPS_PROXY=")), "no proxy env without a gateway");
  // The workspace mount is still the only thing the agent sees (FS isolation).
  assert.ok(flagValues(argv, "-v").includes("/host/ws:/workspace"));
});

test("buildDockerRunArgs refuses an open network or a missing image", () => {
  assert.throws(() => buildDockerRunArgs(restrictedSpec({ network: { mode: "open" } }), "n"), /container/);
  const noImage = restrictedSpec();
  delete (noImage as { image?: unknown }).image;
  assert.throws(() => buildDockerRunArgs(noImage, "n", "/tmp/metabench-secrets.env"), /image/);
  assert.throws(() => buildDockerRunArgs(restrictedSpec(), "n"), /env-file/);
});

test("formatDockerEnvFile writes single-line docker env-file content", () => {
  assert.equal(formatDockerEnvFile({ ANTHROPIC_API_KEY: "sk-test", OPENAI_BASE_URL: "https://example.test" }), [
    "ANTHROPIC_API_KEY=sk-test",
    "OPENAI_BASE_URL=https://example.test",
    "",
  ].join("\n"));
  assert.throws(() => formatDockerEnvFile({ "BAD-KEY": "x" }), /invalid docker env key/);
  assert.throws(() => formatDockerEnvFile({ OK: "line\nbreak" }), /single-line/);
});

test("toLaunchNetwork maps the orchestrator field (or its absence) to a LaunchNetwork", () => {
  assert.deepEqual(toLaunchNetwork(undefined), { mode: "open" });
  assert.deepEqual(
    toLaunchNetwork({ mode: "model-apis", containerize: false, allow: [] }),
    { mode: "open" },
    "containerize=false -> trusted/manual open launch",
  );
  assert.deepEqual(
    toLaunchNetwork({ mode: "open", containerize: true, allow: [] }),
    { mode: "container" },
    "sandbox-only: containerized, no gateway fields",
  );
  assert.deepEqual(
    toLaunchNetwork({ mode: "model-apis", containerize: true, dockerNetwork: "n", proxyUrl: "u", allow: [], logPath: "l" }),
    { mode: "container", dockerNetwork: "n", proxyUrl: "u" },
  );
});

test("mergeHostEnv overlays spec env + secrets onto process.env", () => {
  const merged = mergeHostEnv(restrictedSpec({ env: { FOO: "bar" }, secretEnv: { SEC: "x" } }));
  assert.equal(merged.FOO, "bar");
  assert.equal(merged.SEC, "x");
  assert.ok("PATH" in merged, "inherits process.env");
});

test("collectAuthEnv forwards only present auth keys per harness", () => {
  assert.deepEqual(collectAuthEnv("claude-code", { ANTHROPIC_API_KEY: "a", IRRELEVANT: "x" }), {
    ANTHROPIC_API_KEY: "a",
  });
  assert.deepEqual(collectAuthEnv("claude-code-ruflo", { CLAUDE_CODE_OAUTH_TOKEN: "t" }), {
    CLAUDE_CODE_OAUTH_TOKEN: "t",
  });
  assert.deepEqual(collectAuthEnv("codex", { OPENAI_API_KEY: "k" }), { OPENAI_API_KEY: "k" });
  assert.deepEqual(collectAuthEnv("opencode", { OPENROUTER_API_KEY: "r" }), { OPENROUTER_API_KEY: "r" });
});

test("harnessImageKey maps variants and rejects unknown harnesses", () => {
  assert.equal(harnessImageKey("claude-code"), "claude-code");
  assert.equal(harnessImageKey("claude-code-ruflo"), "claude-code");
  assert.equal(harnessImageKey("codex"), "codex");
  assert.equal(harnessImageKey("opencode"), "opencode");
  assert.throws(() => harnessImageKey("echo"), /no harness image/);
});

test("parseVersionLine matches each harness's --version shape", () => {
  assert.equal(parseVersionLine("claude-code", "1.2.3 (Claude Code)\n"), "1.2.3 (Claude Code)");
  assert.equal(parseVersionLine("codex", "codex-cli 0.139.0\n"), "codex-cli 0.139.0");
  assert.equal(parseVersionLine("opencode", "\n1.17.7\n"), "opencode 1.17.7");
  assert.equal(parseVersionLine("claude-code", ""), "claude-code-cli (version unknown)");
  assert.equal(parseVersionLine("opencode", ""), "opencode (version unknown)");
});
