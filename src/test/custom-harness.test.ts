import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getAdapter } from "../adapters/registry.js";
import { createUserHarnessProfile, loadHarnessProfileSync } from "../adapters/user-harness.js";
import {
  customDockerfileLayersOnBaseImage,
  harnessImageKey,
  harnessImageKeyMaybe,
  resolveHarnessCliVersion,
} from "../adapters/harness-images.js";
import { defaultAllowFor } from "../runner/network-allowlist.js";
import {
  CustomAdapter,
  customHarnessEnv,
  customHarnessSecretValues,
  planCustomInvocation,
} from "../adapters/custom.js";
import { HARNESS_SMOKE_PROMPT, resolveSmokeBaseImage } from "../adapters/harness-smoke.js";
import { SecretRegistry } from "../adapters/secrets.js";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const cliPath = join(repoRoot, "bin", "metabench.js");

const VALID_DOCKERFILE = "ARG BASE_IMAGE\nFROM ${BASE_IMAGE}\nRUN echo custom-agent\n";

function manifest(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    name: "mycli",
    type: "custom",
    effort: "not_applicable",
    model: "my-model-1",
    version: "1.2.3",
    dockerfile: "Dockerfile",
    command: ["my-agent", "run", "--prompt", "{{PROMPT}}"],
    authEnv: ["MY_API_KEY"],
    allowHosts: ["api.myprovider.dev"],
    ...overrides,
  });
}

// Write a hand-authored custom bundle under a temp METABENCH_HOME and run `fn`
// with that home active; restores env and cleans up afterwards.
async function withCustomHome(
  bundle: { name: string; harnessJson: string; dockerfile?: string | null },
  fn: (home: string) => Promise<void> | void,
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "metabench-custom-"));
  const home = join(root, "home");
  const prior = process.env.METABENCH_HOME;
  process.env.METABENCH_HOME = home;
  try {
    const dir = join(home, "harnesses", bundle.name);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "harness.json"), bundle.harnessJson, "utf8");
    if (bundle.dockerfile !== null) {
      await writeFile(join(dir, "Dockerfile"), bundle.dockerfile ?? VALID_DOCKERFILE, "utf8");
    }
    await fn(home);
  } finally {
    if (prior === undefined) delete process.env.METABENCH_HOME;
    else process.env.METABENCH_HOME = prior;
    await rm(root, { recursive: true, force: true });
  }
}

interface CliResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

function runCli(args: string[], env: NodeJS.ProcessEnv): Promise<CliResult> {
  return new Promise((resolveRun, rejectRun) => {
    // Keep the developer's untracked repo-root .env out of these CLI runs.
    const isolated = { ...env, METABENCH_ENV_FILE: join(tmpdir(), `metabench-no-dotenv-${process.pid}`, ".env") };
    execFile(process.execPath, [cliPath, ...args], { cwd: repoRoot, env: isolated, timeout: 20_000 }, (err, stdout, stderr) => {
      if (!err) {
        resolveRun({ exitCode: 0, stdout, stderr });
        return;
      }
      const code = (err as NodeJS.ErrnoException).code;
      if (typeof code === "number") {
        resolveRun({ exitCode: code, stdout, stderr });
        return;
      }
      rejectRun(new Error(`CLI did not exit normally: ${err.message}\nstderr:\n${stderr}`));
    });
  });
}

test("planCustomInvocation pipes the prompt to stdin by default", () => {
  const plan = planCustomInvocation(["my-agent", "run"], "solve it");
  assert.deepEqual(plan, { bin: "my-agent", args: ["run"], promptInArgv: false });
});

test("planCustomInvocation substitutes the {{PROMPT}} token in argv and closes stdin", () => {
  const plan = planCustomInvocation(["my-agent", "--task={{PROMPT}}!", "-v"], "do X");
  assert.equal(plan.bin, "my-agent");
  assert.deepEqual(plan.args, ["--task=do X!", "-v"]);
  assert.equal(plan.promptInArgv, true);
});

test("planCustomInvocation rejects an empty command", () => {
  assert.throws(() => planCustomInvocation([], "x"), /non-empty argv/);
});

test("customHarnessEnv loads a dotenv file and lets declared process env win", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-custom-env-"));
  const envFile = join(root, ".env");
  try {
    await writeFile(envFile, "FROM_FILE=yes\nOVERRIDE=from-file\n", "utf8");
    assert.deepEqual(
      await customHarnessEnv(envFile, ["OVERRIDE", "FROM_PROCESS"], {
        OVERRIDE: "",
        FROM_PROCESS: "yes",
      }),
      { FROM_FILE: "yes", OVERRIDE: "", FROM_PROCESS: "yes" },
    );
    await assert.rejects(() => customHarnessEnv(join(root, "missing.env"), undefined, {}), /envFile is not readable/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("customHarnessSecretValues excludes ordinary dotenv flags and includes declared or secret-named values", () => {
  assert.deepEqual(
    customHarnessSecretValues(
      { FEATURE_FLAG: "1", MODE: "oauth", MY_API_KEY: "key-secret-value", OPAQUE: "declared-secret" },
      ["OPAQUE"],
    ),
    ["key-secret-value", "declared-secret"],
  );
});

test("customHarnessSecretValues skips unscrubbable values of undeclared secret-looking names", () => {
  const values = customHarnessSecretValues(
    { MAX_OUTPUT_TOKENS: "32000", SORT_KEY: "name", CURSOR_API_KEY: "key_abcdefghijklmnop" },
    ["CURSOR_API_KEY"],
  );
  assert.deepEqual(values, ["key_abcdefghijklmnop"]);
  // The registry accepts the result instead of aborting the run.
  new SecretRegistry().addMany(values);
});

test("resolveSmokeBaseImage defaults to debian and honors the env override", () => {
  assert.equal(resolveSmokeBaseImage({}), "debian:bookworm-slim");
  assert.equal(resolveSmokeBaseImage({ METABENCH_HARNESS_SMOKE_BASE: "node:22-slim" }), "node:22-slim");
  assert.equal(resolveSmokeBaseImage({ METABENCH_HARNESS_SMOKE_BASE: "   " }), "debian:bookworm-slim");
});

test("the smoke prompt is a short hello that tells the harness to stop", () => {
  assert.match(HARNESS_SMOKE_PROMPT, /smoke test/i);
  assert.match(HARNESS_SMOKE_PROMPT, /greeting/i);
});

test("customDockerfileLayersOnBaseImage requires ARG + a final FROM ${BASE_IMAGE}", () => {
  // Accepted shapes.
  assert.equal(customDockerfileLayersOnBaseImage("ARG BASE_IMAGE\nFROM ${BASE_IMAGE}\nRUN x\n"), true);
  assert.equal(customDockerfileLayersOnBaseImage("ARG BASE_IMAGE\nFROM $BASE_IMAGE\n"), true);
  assert.equal(
    customDockerfileLayersOnBaseImage("ARG BASE_IMAGE\nFROM node:22 AS build\nFROM ${BASE_IMAGE}\n"),
    true,
  );
  assert.equal(customDockerfileLayersOnBaseImage("ARG BASE_IMAGE\nFROM --platform=linux/amd64 ${BASE_IMAGE}\n"), true);
  // Rejected shapes.
  assert.equal(customDockerfileLayersOnBaseImage("FROM ${BASE_IMAGE}\n"), false, "missing ARG");
  assert.equal(customDockerfileLayersOnBaseImage("ARG BASE_IMAGE\nFROM alpine:3\n"), false, "final stage not base");
  assert.equal(
    customDockerfileLayersOnBaseImage("ARG BASE_IMAGE\nFROM ${BASE_IMAGE} AS base\nFROM alpine:3\n"),
    false,
    "multi-stage ending on a non-base stage",
  );
  assert.equal(
    customDockerfileLayersOnBaseImage("ARG BASE_IMAGE\n# FROM ${BASE_IMAGE}\nFROM alpine:3\n"),
    false,
    "commented FROM must not count",
  );
  assert.equal(
    customDockerfileLayersOnBaseImage("ARG BASE_IMAGE_FOO\nFROM ${BASE_IMAGE_FOO}\n"),
    false,
    "BASE_IMAGE_FOO must not prefix-match BASE_IMAGE",
  );
});

test("custom harness manifest rejects a non-bundle-relative dockerfile path", async () => {
  for (const bad of ["/abs/Dockerfile", "~/x/Dockerfile", "../escape/Dockerfile"]) {
    const json = manifest({ dockerfile: bad, command: ["a"] });
    await withCustomHome({ name: "mycli", harnessJson: json }, () => {
      assert.throws(() => loadHarnessProfileSync("mycli"), /bundle-relative/, `expected rejection for ${bad}`);
    });
  }
});

test("custom harness envFile resolves relative to the bundle", async () => {
  await withCustomHome({ name: "mycli", harnessJson: manifest({ envFile: "secrets/.env" }) }, (home) => {
    const raw = getAdapter("mycli") as unknown as { opts: { envFile?: string } };
    assert.equal(raw.opts.envFile, join(home, "harnesses", "mycli", "secrets", ".env"));
  });
});

test("custom harness envFile must be a non-empty string", async () => {
  await withCustomHome({ name: "mycli", harnessJson: manifest({ envFile: "" }) }, () => {
    assert.throws(() => loadHarnessProfileSync("mycli"), /"envFile" must be a non-empty string/);
  });
});

test("custom harness profile resolves to a CustomAdapter and keys to no CLI image", async () => {
  await withCustomHome({ name: "mycli", harnessJson: manifest() }, () => {
    const profile = loadHarnessProfileSync("mycli");
    assert.ok(profile);
    assert.equal(profile.manifest.type, "custom");
    assert.deepEqual(profile.manifest.command, ["my-agent", "run", "--prompt", "{{PROMPT}}"]);

    const raw = getAdapter("mycli");
    assert.ok(raw instanceof CustomAdapter);
    assert.deepEqual(raw.settings, { effort: "not_applicable" });
    const adapter = raw as unknown as {
      name: string;
      opts: { model?: string; command: string[]; authEnv?: string[] };
    };
    assert.equal(adapter.name, "mycli");
    assert.equal(adapter.opts.model, "my-model-1");
    assert.deepEqual(adapter.opts.command, ["my-agent", "run", "--prompt", "{{PROMPT}}"]);
    assert.deepEqual(adapter.opts.authEnv, ["MY_API_KEY"]);

    // A custom harness ships its own image, so it maps to no embedded CLI key.
    assert.equal(harnessImageKeyMaybe("mycli"), undefined);
    assert.throws(() => harnessImageKey("mycli"), /no harness image is defined/);

    // Version is the profile's declared value; egress hosts come from allowHosts.
    assert.equal(resolveHarnessCliVersion("mycli", process.env), "1.2.3");
    assert.deepEqual(defaultAllowFor("mycli", {}), ["api.myprovider.dev"]);
  });
});

test("custom harness version defaults to 'custom' when the profile omits it", async () => {
  const json = manifest();
  const parsed = JSON.parse(json);
  delete parsed.version;
  await withCustomHome({ name: "mycli", harnessJson: JSON.stringify(parsed) }, () => {
    assert.equal(resolveHarnessCliVersion("mycli", process.env), "custom");
  });
});

test("custom harness manifest without a command is rejected at load", async () => {
  const json = manifest({ command: undefined });
  await withCustomHome({ name: "mycli", harnessJson: json }, () => {
    assert.throws(() => loadHarnessProfileSync("mycli"), /"command"/);
  });
});

test("custom harness manifest rejects the removed custom wrapper", async () => {
  const json = manifest({ custom: { command: ["my-agent", "run"] } });
  await withCustomHome({ name: "mycli", harnessJson: json }, () => {
    assert.throws(() => loadHarnessProfileSync("mycli"), /removed field "custom"/);
  });
});

test("harness create refuses --type custom (bundles are hand-authored)", async () => {
  await withCustomHome({ name: "unused", harnessJson: manifest() }, async () => {
    await assert.rejects(
      createUserHarnessProfile({ name: "scaffolded", type: "custom", env: process.env }),
      /authored as a bundle/,
    );
  });
});

test("harness validate (all) statically accepts a well-formed custom bundle", async () => {
  await withCustomHome({ name: "mycli", harnessJson: manifest() }, async (home) => {
    // No name → fast static sweep (no image build / hello), so a bundle whose
    // command is not yet runnable still passes its static checks.
    const res = await runCli(["--json", "harness", "validate"], { ...process.env, METABENCH_HOME: home });
    assert.equal(res.exitCode, 0, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
    const out = JSON.parse(res.stdout) as { profiles: Array<{ name: string; ok: boolean }> };
    const mycli = out.profiles.find((p) => p.name === "mycli");
    assert.equal(mycli?.ok, true, `mycli should statically validate; profiles: ${JSON.stringify(out.profiles)}`);
  });
});

test("harness validate flags a custom Dockerfile that ignores BASE_IMAGE", async () => {
  await withCustomHome({ name: "mycli", harnessJson: manifest(), dockerfile: "FROM alpine:3\nRUN echo hi\n" }, async (home) => {
    const res = await runCli(["--json", "harness", "validate", "mycli"], { ...process.env, METABENCH_HOME: home });
    assert.equal(res.exitCode, 1, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
    const out = JSON.parse(res.stdout) as { ok: boolean; profiles: Array<{ ok: boolean; issues: string[] }> };
    assert.equal(out.ok, false);
    assert.match(out.profiles[0]?.issues.join(" ") ?? "", /BASE_IMAGE/);
  });
});

test("harness validate flags a multi-stage Dockerfile whose final stage is not the base image", async () => {
  const dockerfile = "ARG BASE_IMAGE\nFROM ${BASE_IMAGE} AS base\nFROM alpine:3\nRUN echo hi\n";
  await withCustomHome({ name: "mycli", harnessJson: manifest(), dockerfile }, async (home) => {
    const res = await runCli(["--json", "harness", "validate", "mycli"], { ...process.env, METABENCH_HOME: home });
    assert.equal(res.exitCode, 1, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
    const out = JSON.parse(res.stdout) as { ok: boolean; profiles: Array<{ ok: boolean; issues: string[] }> };
    assert.equal(out.ok, false);
    assert.match(out.profiles[0]?.issues.join(" ") ?? "", /final stage/);
  });
});

test("harness validate flags a missing custom Dockerfile", async () => {
  await withCustomHome({ name: "mycli", harnessJson: manifest(), dockerfile: null }, async (home) => {
    const res = await runCli(["--json", "harness", "validate", "mycli"], { ...process.env, METABENCH_HOME: home });
    assert.equal(res.exitCode, 1, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
    const out = JSON.parse(res.stdout) as { ok: boolean; profiles: Array<{ ok: boolean; issues: string[] }> };
    assert.equal(out.ok, false);
    assert.match(out.profiles[0]?.issues.join(" ") ?? "", /dockerfile is not a file/);
  });
});

test("harness validate flags a missing custom envFile", async () => {
  await withCustomHome({ name: "mycli", harnessJson: manifest({ envFile: "missing.env" }) }, async (home) => {
    const res = await runCli(["--json", "harness", "validate", "mycli"], { ...process.env, METABENCH_HOME: home });
    assert.equal(res.exitCode, 1, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
    const out = JSON.parse(res.stdout) as { ok: boolean; profiles: Array<{ issues: string[] }> };
    assert.match(out.profiles[0]?.issues.join(" ") ?? "", /envFile is not a file/);
  });
});

// The run.json API, end to end on the open launch path (no docker): the command
// sees $METABENCH_RUN, its metrics become the adapter result, and the file is
// removed from the workspace so it never reaches the diff or grading.
async function runCustomWithScript(script: string, options: { authEnv?: string[] } = {}) {
  const workspaceDir = await mkdtemp(join(tmpdir(), "metabench-custom-ws-"));
  const logDir = await mkdtemp(join(tmpdir(), "metabench-custom-log-"));
  const adapter = new CustomAdapter({
    effort: "not_applicable",
    name: "mycli",
    command: ["sh", "-c", script],
    model: "my-model-1",
    ...options,
  });
  try {
    const result = await adapter.run({
      prompt: "solve it",
      workspaceDir,
      manifest: {} as never,
      instruction: {} as never,
      env: { runId: "test-run", logDir },
      secrets: new SecretRegistry(),
    });
    return {
      result,
      runJsonGone: !existsSync(join(workspaceDir, ".metabench", "run.json")),
      siblingPreserved: existsSync(join(workspaceDir, ".metabench", "keep.txt")),
      transcript: await readFile(join(logDir, "transcript.log"), "utf8"),
      stderr: await readFile(join(logDir, "custom.stderr.log"), "utf8").catch(() => ""),
    };
  } finally {
    await rm(workspaceDir, { recursive: true, force: true });
    await rm(logDir, { recursive: true, force: true });
  }
}

test("custom adapter forwards the profile model as METABENCH_HARNESS_MODEL", async () => {
  const { result, transcript } = await runCustomWithScript(`printf '%s' "$METABENCH_HARNESS_MODEL"`);
  assert.equal(result.exitReason, "success");
  assert.equal(transcript, "my-model-1");
});

test("custom adapter reports canonical metrics from $METABENCH_RUN", async () => {
  const { result, runJsonGone } = await runCustomWithScript(
    `mkdir -p "$(dirname "$METABENCH_RUN")"; printf '%s' '{"tokens_in":120,"tokens_out":30,"cache_read_tokens":0,"cache_creation_tokens":0,"cost_usd":0.25,"models":[{"model":"my-model-1","tokens_in":120,"tokens_out":30,"cache_read_tokens":0,"cache_creation_tokens":0,"cost_usd":0.25}]}' > "$METABENCH_RUN"`,
  );
  assert.equal(result.exitReason, "success");
  assert.equal(result.tokensIn, 120);
  assert.equal(result.tokensOut, 30);
  assert.equal(result.costUsd, 0.25);
  assert.equal(result.costUsdAvailable, undefined, "a reported cost_usd stays available");
  assert.equal(result.usageComplete, undefined, "valid metrics are complete");
  assert.deepEqual(result.models, [
    { modelId: "my-model-1", tokensIn: 120, tokensOut: 30, cacheReadTokens: 0, cacheCreationTokens: 0, costUsd: 0.25 },
  ]);
  assert.ok(runJsonGone, "run.json must be removed from the workspace");
});

test("custom adapter flags cost unavailable when run.json omits cost_usd", async () => {
  const { result, runJsonGone } = await runCustomWithScript(
    `mkdir -p "$(dirname "$METABENCH_RUN")"; printf '%s' '{"tokens_in":120,"tokens_out":30,"cache_read_tokens":5,"cache_creation_tokens":2}' > "$METABENCH_RUN"`,
  );
  assert.equal(result.exitReason, "success");
  assert.equal(result.tokensIn, 120);
  assert.equal(result.tokensOut, 30);
  assert.equal(result.cacheReadTokens, 5);
  assert.equal(result.cacheCreationTokens, 2);
  // Tokens are real; the dollar zero is a placeholder, not a free run.
  assert.equal(result.costUsd, 0);
  assert.equal(result.costUsdAvailable, false);
  assert.equal(result.usageComplete, undefined, "valid token metrics remain priceable");
  assert.ok(runJsonGone, "run.json must be removed from the workspace");
});

test("custom adapter ignores malformed run.json without failing the run", async () => {
  const { result, runJsonGone } = await runCustomWithScript(
    `mkdir -p "$(dirname "$METABENCH_RUN")"; printf 'not json' > "$METABENCH_RUN"`,
  );
  assert.equal(result.exitReason, "success");
  assert.equal(result.tokensIn, 0);
  assert.equal(result.costUsd, 0);
  assert.equal(result.costUsdAvailable, false);
  assert.equal(result.usageComplete, false);
  assert.equal(result.models, undefined);
  assert.ok(runJsonGone, "a malformed run.json must still be removed");
});

test("custom adapter retains partial token counters independently of reported dollars", async () => {
  const { result, runJsonGone } = await runCustomWithScript(
    `printf '%s' '{"tokens_in":120,"tokens_out":30,"cache_read_tokens":5,"cache_creation_tokens":2,"cost_usd":0.25,"usage_complete":false,"models":[{"model":"my-model-1","tokens_in":120,"tokens_out":30,"cache_read_tokens":5,"cache_creation_tokens":2}]}' > "$METABENCH_RUN"`,
  );
  assert.equal(result.exitReason, "success");
  assert.equal(result.tokensIn, 120);
  assert.equal(result.tokensOut, 30);
  assert.equal(result.cacheReadTokens, 5);
  assert.equal(result.cacheCreationTokens, 2);
  assert.equal(result.costUsd, 0.25);
  assert.equal(result.usageComplete, false);
  assert.equal(result.costUsdAvailable, undefined, "reported dollars are independent of token capture");
  assert.equal(result.models?.[0]?.tokensIn, 120);
  assert.ok(runJsonGone);
});

test("custom adapter accepts explicitly complete usage and rejects a non-boolean flag", async () => {
  const { result: complete } = await runCustomWithScript(
    `printf '%s' '{"tokens_in":120,"tokens_out":30,"cache_read_tokens":0,"cache_creation_tokens":0,"usage_complete":true}' > "$METABENCH_RUN"`,
  );
  assert.equal(complete.tokensIn, 120);
  assert.equal(complete.usageComplete, true);
  assert.equal(complete.costUsdAvailable, false, "complete tokens do not imply a reported dollar cost");

  const { result: invalid, runJsonGone } = await runCustomWithScript(
    `printf '%s' '{"tokens_in":120,"tokens_out":30,"cache_read_tokens":0,"cache_creation_tokens":0,"usage_complete":"false"}' > "$METABENCH_RUN"`,
  );
  assert.equal(invalid.tokensIn, 0);
  assert.equal(invalid.usageComplete, false);
  assert.equal(invalid.costUsdAvailable, false);
  assert.ok(runJsonGone);
});

test("custom adapter reports zero usage when no run.json is written", async () => {
  const { result } = await runCustomWithScript("true");
  assert.equal(result.tokensIn, 0);
  assert.equal(result.costUsd, 0);
  assert.equal(result.costUsdAvailable, false);
  assert.equal(result.usageComplete, false);
  assert.equal(result.models, undefined);
});

test("custom adapter preserves stdout and stderr when the agent times out", async () => {
  const workspaceDir = await mkdtemp(join(tmpdir(), "metabench-custom-timeout-ws-"));
  const logDir = await mkdtemp(join(tmpdir(), "metabench-custom-timeout-log-"));
  const adapter = new CustomAdapter({
    effort: "not_applicable",
    name: "mycli",
    command: [
      "sh",
      "-c",
      "printf 'before timeout\\n'; printf 'timeout diagnostics\\n' >&2; sleep 60",
    ],
  });
  try {
    // A timeout is the agent running out of clock, not an infra fault: the
    // adapter returns the salvaged run as agent_error instead of throwing, so
    // the repeat is graded and stays in the same denominator as every other
    // harness. Throwing here made the orchestrator record infra_error, which
    // aggregate.ts drops from every stat block.
    const result = await adapter.run({
      prompt: "solve it",
      workspaceDir,
      manifest: {} as never,
      instruction: {} as never,
      env: { runId: "timeout-run", logDir, agentTimeoutMs: 250 },
      secrets: new SecretRegistry(),
    });
    assert.equal(result.exitReason, "agent_error");
    assert.match(
      await readFile(join(logDir, "custom.stderr.log"), "utf8"),
      /agent timed out after 0s/,
    );
    assert.equal(await readFile(join(logDir, "transcript.log"), "utf8"), "before timeout\n");
    assert.match(
      await readFile(join(logDir, "custom.stderr.log"), "utf8"),
      /timeout diagnostics/,
    );
  } finally {
    await rm(workspaceDir, { recursive: true, force: true });
    await rm(logDir, { recursive: true, force: true });
  }
});

test("custom adapter removes a directory left at the run.json path without reading it", async () => {
  const { result, runJsonGone } = await runCustomWithScript(`mkdir -p "$METABENCH_RUN"`);
  assert.equal(result.tokensIn, 0);
  assert.ok(runJsonGone, "a directory at the run.json path must be removed");
});

test("custom adapter preserves siblings beside the reserved run.json path", async () => {
  const { siblingPreserved } = await runCustomWithScript(
    `mkdir -p "$(dirname "$METABENCH_RUN")"; printf keep > "$(dirname "$METABENCH_RUN")/keep.txt"; printf '%s' '{"tokens_in":0,"tokens_out":0,"cache_read_tokens":0,"cache_creation_tokens":0,"cost_usd":0}' > "$METABENCH_RUN"`,
  );
  assert.ok(siblingPreserved);
});

test("custom adapter redacts forwarded credentials from logs and completion fields", async () => {
  const prior = process.env.MY_API_KEY;
  process.env.MY_API_KEY = "fake-secret-token";
  try {
    const { result, transcript, stderr } = await runCustomWithScript(
      `printf '{"success":false,"error":"%s","outputs":[]}\\n' "$MY_API_KEY"; printf '%s\\n' "$MY_API_KEY" >&2`,
      { authEnv: ["MY_API_KEY"] },
    );
    const persisted = JSON.stringify({ result, transcript, stderr });
    assert.equal(persisted.includes("fake-secret-token"), false);
    assert.match(transcript, /\[REDACTED\]/);
    assert.match(stderr, /\[REDACTED\]/);
    assert.equal(result.completion?.error, "[REDACTED]");
  } finally {
    if (prior === undefined) delete process.env.MY_API_KEY;
    else process.env.MY_API_KEY = prior;
  }
});

test("custom adapter rejects an unsafe-short declared credential before launch", async () => {
  const prior = process.env.SHORT_AUTH_TOKEN;
  process.env.SHORT_AUTH_TOKEN = "1";
  try {
    await assert.rejects(
      () => runCustomWithScript("exit 99", { authEnv: ["SHORT_AUTH_TOKEN"] }),
      (error: unknown) => {
        assert.match((error as Error).message, /cannot be safely scrubbed/);
        assert.equal((error as Error).message.includes('credential "1"'), false);
        return true;
      },
    );
  } finally {
    if (prior === undefined) delete process.env.SHORT_AUTH_TOKEN;
    else process.env.SHORT_AUTH_TOKEN = prior;
  }
});

// A timeout no longer throws, so a usage file the CLI flushed before the kill
// now reaches the result. It is partial by construction and must not be
// reported as a genuine total, or a killed run looks cheap and fully measured.
test("a timed-out custom run reports its usage as incomplete and its cost as unknown", async () => {
  const workspaceDir = await mkdtemp(join(tmpdir(), "metabench-custom-timeout-usage-ws-"));
  const logDir = await mkdtemp(join(tmpdir(), "metabench-custom-timeout-usage-log-"));
  const adapter = new CustomAdapter({
    effort: "not_applicable",
    name: "mycli",
    command: [
      // Flush a complete-looking usage report, then hang past the deadline.
      // Hanging in-process (not via a child `sleep`) lets the kill close the
      // pipe immediately, so the test costs milliseconds rather than seconds.
      process.execPath,
      "-e",
      "const fs=require('node:fs'),p=require('node:path');" +
        "fs.mkdirSync(p.dirname(process.env.METABENCH_RUN),{recursive:true});" +
        "fs.writeFileSync(process.env.METABENCH_RUN,JSON.stringify({tokens_in:1000,tokens_out:200,cost_usd:1.25}));" +
        "setInterval(()=>{},1000)",
    ],
  });
  try {
    const result = await adapter.run({
      prompt: "solve it",
      workspaceDir,
      manifest: {} as never,
      instruction: {} as never,
      env: { runId: "timeout-usage-run", logDir, agentTimeoutMs: 250 },
      secrets: new SecretRegistry(),
    });
    assert.equal(result.exitReason, "agent_error");
    assert.equal(result.usageComplete, false);
    assert.equal(result.costUsdAvailable, false);
  } finally {
    await rm(workspaceDir, { recursive: true, force: true });
    await rm(logDir, { recursive: true, force: true });
  }
});
