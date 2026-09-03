import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LaunchCleanupError,
  buildDockerRunArgs,
  collectAuthEnv,
  collectSecretValues,
  copyWorkspaceBack,
  formatDockerEnvFile,
  launchHarness,
  mergeHostEnv,
  removeDockerContainer,
  toLaunchNetwork,
  type LaunchSpec,
  waitForLaunchExit,
} from "../adapters/launch.js";
import { harnessImageKey } from "../adapters/harness-images.js";
import { REDACTED, SecretRegistry } from "../adapters/secrets.js";
import { CLEANUP_BACKOFF_MS } from "../runner/docker.js";
import { exec } from "../util/exec.js";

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

  assert.deepEqual(argv.slice(0, 5), [
    "run",
    "-i",
    "--sig-proxy=false",
    "--name",
    "metabench-harness-fixed",
  ]);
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
  assert.ok(
    argv.indexOf("/tmp/metabench-secrets.env") < argv.indexOf("CLAUDE_CONFIG_DIR=/harness-config"),
    "explicit harness env must override dotenv values",
  );
  assert.ok(!argv.some((v) => v.includes("sk-test")), "secret value must not appear in docker argv");
  if (typeof process.getuid === "function" && process.getuid() !== 0) {
    assert.ok(eVals.includes("HOME=/tmp"), "non-root containers need a writable HOME");
  }

  const vVals = flagValues(argv, "-v");
  assert.ok(!vVals.some((v) => v.includes(":/workspace")), "workspace must be baked into the runtime image");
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
  assert.ok(
    !flagValues(argv, "-v").some((v) => v.includes(":/workspace")),
    "sandbox-only launches still use an image workspace",
  );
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

test("removeDockerContainer retries until docker confirms the container is absent", async () => {
  const calls: string[][] = [];
  let checks = 0;
  await removeDockerContainer("metabench-harness-fixed", async (_command, args) => {
    calls.push(args);
    if (args[0] === "rm") {
      return { exitCode: checks === 0 ? 1 : 0, signal: null, stdout: "", stderr: "busy", timedOut: false, wallClockMs: 1 };
    }
    checks += 1;
    return {
      exitCode: 0,
      signal: null,
      stdout: checks === 1 ? "metabench-harness-fixed\nother\n" : "other\n",
      stderr: "",
      timedOut: false,
      wallClockMs: 1,
    };
  }, async () => {});
  assert.equal(calls.filter((args) => args[0] === "rm").length, 2);
  assert.equal(calls.filter((args) => args[0] === "ps").length, 2);
});

test("removeDockerContainer rejects when removal cannot be verified", async () => {
  let attempts = 0;
  const delays: number[] = [];
  await assert.rejects(
    () => removeDockerContainer("stuck", async (_command, args) => {
      if (args[0] === "rm") attempts += 1;
      return {
        exitCode: args[0] === "rm" ? 1 : 0,
        signal: null,
        stdout: args[0] === "ps" ? "stuck\n" : "",
        stderr: "daemon busy",
        timedOut: false,
        wallClockMs: 1,
      };
    }, async (ms) => { delays.push(ms); }),
    /cleanup failed for stuck after 3 attempts/,
  );
  assert.equal(attempts, 3);
  assert.deepEqual(delays, [...CLEANUP_BACKOFF_MS]);
});

test("copyWorkspaceBack replaces the workspace only after a confirmed copy", async () => {
  const parent = mkdtempSync(join(tmpdir(), "metabench-copyback-"));
  const workspaceDir = join(parent, "workspace");
  mkdirSync(workspaceDir);
  writeFileSync(join(workspaceDir, "stale.txt"), "old");
  await copyWorkspaceBack("metabench-harness-fixed", workspaceDir, async (_command, args) => {
    assert.equal(args[0], "cp");
    assert.equal(args[1], "metabench-harness-fixed:/workspace/.");
    // Fake the daemon: drop the container's content into the staging dir.
    writeFileSync(join(args[2], "solution.txt"), "new");
    return { exitCode: 0, signal: null, stdout: "", stderr: "", timedOut: false, wallClockMs: 1 };
  });
  assert.equal(readFileSync(join(workspaceDir, "solution.txt"), "utf8"), "new");
  assert.equal(existsSync(join(workspaceDir, "stale.txt")), false, "stale workspace contents are replaced");
  assert.deepEqual(readdirSync(parent), ["workspace"], "no staging directory is left behind");
});

test("copyWorkspaceBack leaves the original workspace intact when docker cp fails", async () => {
  const parent = mkdtempSync(join(tmpdir(), "metabench-copyback-"));
  const workspaceDir = join(parent, "workspace");
  mkdirSync(workspaceDir);
  writeFileSync(join(workspaceDir, "precious.txt"), "paid run output");
  await assert.rejects(
    () => copyWorkspaceBack("metabench-harness-fixed", workspaceDir, async () => ({
      exitCode: 1,
      signal: null,
      stdout: "",
      stderr: "daemon exploded",
      timedOut: false,
      wallClockMs: 1,
    })),
    /docker cp metabench-harness-fixed:\/workspace\/\. failed/,
  );
  assert.equal(readFileSync(join(workspaceDir, "precious.txt"), "utf8"), "paid run output");
  assert.deepEqual(readdirSync(parent), ["workspace"], "the staging directory is cleaned up");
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

test("mergeHostEnv lets explicit harness env override dotenv/secret values", () => {
  const merged = mergeHostEnv(restrictedSpec({ env: { FOO: "bar" }, secretEnv: { FOO: "file", SEC: "x" } }));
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
  assert.deepEqual(
    collectAuthEnv("kimicode", {
      KIMI_MODEL_API_KEY: "k",
      KIMI_MODEL_NAME: "kimi-k3",
      KIMI_MODEL_DISPLAY_NAME: "Kimi K3",
      KIMI_CODE_BASE_URL: "https://api.kimi.com/coding/v1",
    }),
    {
      KIMI_MODEL_NAME: "kimi-k3",
      KIMI_MODEL_API_KEY: "k",
      KIMI_MODEL_DISPLAY_NAME: "Kimi K3",
    },
  );
  assert.deepEqual(collectAuthEnv("opencode", { OPENROUTER_API_KEY: "r" }), { OPENROUTER_API_KEY: "r" });
  assert.deepEqual(
    collectAuthEnv("grok", { XAI_API_KEY: "xai-secret", GROK_CODE_XAI_API_KEY: "legacy" }),
    { XAI_API_KEY: "xai-secret", GROK_CODE_XAI_API_KEY: "legacy" },
  );
});

test("collectSecretValues excludes non-secret transport settings and includes declared references", () => {
  assert.deepEqual(
    collectSecretValues("claude-code", {
      ANTHROPIC_API_KEY: "secret-key-value",
      ANTHROPIC_BASE_URL: "https://proxy.example",
      MCP_TOKEN: "mcp-secret-value",
    }, ["MCP_TOKEN"]),
    ["secret-key-value", "mcp-secret-value"],
  );
});

test("collectSecretValues captures credentials embedded in forwarded base URLs", () => {
  const url =
    "https://proxy-user-name:embedded-token-value@proxy.example/v1?api_key=query-token-value&api-version=2026";
  const values = collectSecretValues("claude-code", {
    ANTHROPIC_API_KEY: "secret-key-value",
    ANTHROPIC_BASE_URL: url,
  });
  assert.deepEqual(
    values,
    [
      "secret-key-value",
      url,
      "proxy-user-name",
      "embedded-token-value",
      "query-token-value",
    ],
  );
  const persisted = new SecretRegistry(values).redact(
    `request failed for ${url}: embedded-token-value query-token-value`,
  );
  assert.equal(persisted.includes(url), false);
  assert.equal(persisted, `request failed for ${REDACTED}: ${REDACTED} ${REDACTED}`);
});

test("launchHarness releases an owned config clone after an open-path child exits", async () => {
  let cleanupCount = 0;
  const handle = await launchHarness({
    bin: process.execPath,
    args: ["-e", "process.stdout.write('ok')"],
    env: {},
    workspaceDir: process.cwd(),
    network: { mode: "open" },
    cleanup: () => { cleanupCount += 1; },
  });
  handle.stdin.end();
  assert.deepEqual(await waitForLaunchExit(handle), { code: 0 });
  assert.equal(cleanupCount, 1);
});

test("launchHarness releases its owned clone when secret env-file creation fails", async () => {
  let cleanupCount = 0;
  await assert.rejects(
    () => launchHarness(restrictedSpec({
      secretEnv: { TOKEN: "line\nbreak" },
      cleanup: () => { cleanupCount += 1; },
    })),
    /single-line/,
  );
  assert.equal(cleanupCount, 1);
});

test("launchHarness reports spawn errors only after asynchronous cleanup finishes", async () => {
  let cleaned = false;
  const handle = await launchHarness({
    bin: join(process.cwd(), "definitely-missing-metabench-binary"),
    args: [],
    env: {},
    workspaceDir: process.cwd(),
    network: { mode: "open" },
    cleanup: async () => {
      await new Promise<void>((resolve) => setImmediate(resolve));
      cleaned = true;
    },
  });
  const result = await waitForLaunchExit(handle);
  assert.equal(cleaned, true);
  assert.equal(result.code, null);
  assert.match(result.spawnError?.message ?? "", /ENOENT/);
});

test("launchHarness rejects with the cleanup failure when spawning also fails", async () => {
  const literalCleanupError = new Error("spawn cleanup failure");
  let cleanupCount = 0;
  const handle = await launchHarness({
    bin: join(process.cwd(), "definitely-missing-metabench-binary"),
    args: [],
    env: {},
    workspaceDir: process.cwd(),
    network: { mode: "open" },
    cleanup: async () => {
      cleanupCount += 1;
      await new Promise<void>((resolve) => setImmediate(resolve));
      throw literalCleanupError;
    },
  });
  await assert.rejects(
    () => waitForLaunchExit(handle),
    (error: unknown) => {
      assert.equal(error instanceof LaunchCleanupError, true);
      assert.equal((error as LaunchCleanupError).cause, literalCleanupError);
      return true;
    },
  );
  assert.equal(cleanupCount, 1);
});

test("launchHarness rejects its caller with the literal finalizer failure", async () => {
  const literalCleanupError = new Error("literal cleanup failure");
  let cleanupCount = 0;
  let cleanupFinished = false;
  let normalResultProduced = false;
  const handle = await launchHarness({
    bin: process.execPath,
    args: ["-e", "process.stdout.write('ok')"],
    env: {},
    workspaceDir: process.cwd(),
    network: { mode: "open" },
    cleanup: async () => {
      cleanupCount += 1;
      await new Promise<void>((resolve) => setImmediate(resolve));
      cleanupFinished = true;
      throw literalCleanupError;
    },
  });
  handle.stdin.end();
  await assert.rejects(
    async () => {
      const result = await waitForLaunchExit(handle);
      normalResultProduced = true;
      return result;
    },
    (error: unknown) => {
      assert.equal(error instanceof LaunchCleanupError, true);
      assert.equal((error as LaunchCleanupError).cause, literalCleanupError);
      assert.equal(cleanupFinished, true, "caller observes rejection only after async cleanup settles");
      return true;
    },
  );
  assert.equal(cleanupCount, 1);
  assert.equal(normalResultProduced, false);
});

test("harnessImageKey maps variants and rejects unknown harnesses", () => {
  assert.equal(harnessImageKey("claude-code"), "claude-code");
  assert.equal(harnessImageKey("claude-code-ruflo"), "claude-code");
  assert.equal(harnessImageKey("codex"), "codex");
  assert.equal(harnessImageKey("kimicode"), "kimicode");
  assert.equal(harnessImageKey("grok"), "grok");
  assert.equal(harnessImageKey("opencode"), "opencode");
  assert.throws(() => harnessImageKey("echo"), /no harness image/);
});

test("waitForLaunchExit kills and flags an over-long run as timedOut", async () => {
  const handle = await launchHarness({
    bin: process.execPath,
    args: ["-e", "setTimeout(() => {}, 60_000)"],
    env: {},
    workspaceDir: process.cwd(),
    network: { mode: "open" },
  });
  handle.stdin.end();
  const result = await waitForLaunchExit(handle, 100);
  assert.equal(result.timedOut, true);
  assert.equal(result.code, null);
});

test("a timed-out container copies its workspace checkpoint back before cleanup", { timeout: 30_000 }, async (t) => {
  const inspected = await exec(
    "docker",
    ["image", "inspect", "--format", "{{.Id}}", "node:22-slim"],
    { timeoutMs: 30_000 },
  );
  if (inspected.exitCode !== 0 || inspected.timedOut) {
    t.skip("Docker with local node:22-slim image is required for this copy-back regression");
    return;
  }

  const parent = mkdtempSync(join(tmpdir(), "metabench-timeout-copyback-"));
  const workspaceDir = join(parent, "workspace");
  mkdirSync(workspaceDir);
  t.after(() => rmSync(parent, { recursive: true, force: true }));

  const handle = await launchHarness({
    bin: "node",
    args: [
      "-e",
      "require('node:fs').writeFileSync('/workspace/checkpoint.txt', 'saved'); process.stdout.write('ready\\n'); setInterval(() => {}, 1000)",
    ],
    env: {},
    workspaceDir,
    network: { mode: "container" },
    image: { ref: "node:22-slim", id: inspected.stdout.trim() },
    containerName: `metabench-timeout-copyback-${process.pid}-${Date.now()}`,
  });
  handle.stdin.end();
  t.after(() => handle.kill("SIGKILL"));
  await new Promise<void>((resolve) => handle.stdout.once("data", () => resolve()));

  const result = await waitForLaunchExit(handle, 250);
  assert.equal(result.timedOut, true);
  assert.equal(readFileSync(join(workspaceDir, "checkpoint.txt"), "utf8"), "saved");
});

test("waitForLaunchExit leaves a fast exit untouched by the deadline", async () => {
  const handle = await launchHarness({
    bin: process.execPath,
    args: ["-e", "process.stdout.write('ok')"],
    env: {},
    workspaceDir: process.cwd(),
    network: { mode: "open" },
  });
  handle.stdin.end();
  const result = await waitForLaunchExit(handle, 60_000);
  assert.deepEqual(result, { code: 0 });
});

test("waitForLaunchExit stops the deadline before slow cleanup finishes", async () => {
  let cleaned = false;
  const handle = await launchHarness({
    bin: process.execPath,
    args: ["-e", "process.exit(0)"],
    env: {},
    workspaceDir: process.cwd(),
    network: { mode: "open" },
    cleanup: async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 200));
      cleaned = true;
    },
  });
  handle.stdin.end();
  const result = await waitForLaunchExit(handle, 100);
  assert.deepEqual(result, { code: 0 });
  assert.equal(cleaned, true);
});

// A timeout is the agent running out of clock, not an infrastructure fault.
// claude-code, grok, kimicode, opencode and custom used to throw, which the
// orchestrator records as infra_error and aggregate.ts drops from every stat —
// so the same event vanished for some harnesses and was graded for others.
test("no adapter throws on an agent timeout; every one records agent_error", () => {
  const adapters = ["claude-code", "codex", "grok", "kimicode", "opencode", "custom"];
  for (const name of adapters) {
    const source = readFileSync(join(process.cwd(), "src", "adapters", `${name}.ts`), "utf8");
    assert.doesNotMatch(
      source,
      /if \(launchExit\.timedOut\) \{\s*\n\s*throw new Error\(/,
      `${name} throws on timeout, which turns a graded repeat into an excluded infra_error`,
    );
    assert.match(
      source,
      /launchExit\.timedOut\s*(\?|\)\s*return)\s*\n?\s*"?agent_error/,
      `${name} does not map a timeout to agent_error`,
    );
  }
});

// A CLI may exit before draining the prompt: it crashes, the provider refuses,
// or metabench kills it on a deadline. Every adapter does
// `handle.stdin.write(prompt); handle.stdin.end()`, so without a listener the
// resulting EPIPE became an unhandled stream error that aborted the run. This
// surfaced as a flaky "write EPIPE" on the Linux CI runner.
test("a child that exits before reading the prompt does not blow up on EPIPE", async () => {
  const workspaceDir = mkdtempSync(join(tmpdir(), "metabench-epipe-"));
  try {
    const handle = await launchHarness({
      bin: process.execPath,
      args: ["-e", "process.exit(0)"],
      env: {},
      workspaceDir,
      network: { mode: "open" },
    });
    // Large enough that the pipe buffer cannot absorb it once the child is gone.
    handle.stdin.write("x".repeat(1024 * 1024));
    handle.stdin.end();
    const exit = await waitForLaunchExit(handle, 10_000);
    assert.ok(!exit.timedOut);
    assert.equal(exit.code, 0);
    assert.equal(exit.spawnError, undefined);
  } finally {
    rmSync(workspaceDir, { recursive: true, force: true });
  }
});

// Same bug class as the stdin guard above, in the generic exec helper: a command
// that ignores stdin or exits immediately closes the pipe before `input` lands.
// Without a listener the EPIPE became an unhandled error that killed the run
// rather than returning the child's real exit code. Seen in CI as codex-usage's
// `codex login --with-api-key` test.
test("exec input to a command that never reads stdin returns normally", async () => {
  const result = await exec(process.execPath, ["-e", "process.exit(3)"], {
    input: "x".repeat(1024 * 1024),
  });
  assert.equal(result.exitCode, 3);
  assert.equal(result.timedOut, false);
});
