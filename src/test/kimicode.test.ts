import assert from "node:assert/strict";
import { test } from "node:test";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  aggregateKimiUsage,
  extractKimiFinalMessage,
  KIMI_GATEWAY_RESUME_PROMPT,
  KimicodeAdapter,
  parseKimiJsonLines,
} from "../adapters/kimicode.js";
import { SecretRegistry } from "../adapters/secrets.js";

test("Kimi stream parser returns the last assistant text", () => {
  const stream = [
    '{"role":"meta","type":"system.version","version":"0.27.0"}',
    '{"role":"assistant","content":"checking","tool_calls":[{"id":"1"}]}',
    "not-json",
    '{"role":"tool","tool_call_id":"1","content":"ok"}',
    '{"role":"assistant","content":"done\\n```json\\n{\\"success\\":true,\\"outputs\\":[\\"answer.txt\\"]}\\n```"}',
  ].join("\n");

  assert.equal(parseKimiJsonLines(stream).length, 4);
  assert.equal(
    extractKimiFinalMessage(stream),
    'done\n```json\n{"success":true,"outputs":["answer.txt"]}\n```',
  );
});

test("Kimi usage sums turn records by model and excludes session compaction usage", () => {
  const usage = aggregateKimiUsage([
    {
      type: "usage.record",
      model: "kimi-code/k3",
      usageScope: "turn",
      usage: { inputOther: 100, output: 20, inputCacheRead: 300, inputCacheCreation: 4 },
    },
    {
      type: "usage.record",
      model: "kimi-code/k3",
      usageScope: "session",
      usage: { inputOther: 9999, output: 9999, inputCacheRead: 9999, inputCacheCreation: 9999 },
    },
    {
      type: "usage.record",
      model: "subagent-model",
      usageScope: "turn",
      usage: { inputOther: 7, output: 3, inputCacheRead: 11, inputCacheCreation: 2 },
    },
    {
      type: "usage.record",
      model: "kimi-code/k3",
      usageScope: "turn",
      usage: { inputOther: 50, output: 5, inputCacheRead: 25, inputCacheCreation: 1 },
    },
  ]);

  assert.deepEqual(usage, {
    tokensIn: 157,
    tokensOut: 28,
    cacheReadTokens: 336,
    cacheCreationTokens: 7,
    usageComplete: true,
    models: [
      {
        modelId: "kimi-code/k3",
        tokensIn: 150,
        tokensOut: 25,
        cacheReadTokens: 325,
        cacheCreationTokens: 5,
      },
      {
        modelId: "subagent-model",
        tokensIn: 7,
        tokensOut: 3,
        cacheReadTokens: 11,
        cacheCreationTokens: 2,
      },
    ],
  });
});

test("Kimi usage rejects malformed required counters and keeps valid records diagnostic", () => {
  const malformedOnly = aggregateKimiUsage([
    { type: "usage.record", usageScope: "turn", model: "kimi-code/k3", usage: {} },
  ]);
  assert.equal(malformedOnly.usageComplete, false);
  assert.deepEqual(malformedOnly.models, []);

  const malformedCache = aggregateKimiUsage([
    {
      type: "usage.record",
      usageScope: "turn",
      model: "kimi-code/k3",
      usage: { inputOther: 5, output: 2, inputCacheRead: {}, inputCacheCreation: -1 },
    },
  ]);
  assert.equal(malformedCache.usageComplete, false);
  assert.equal(malformedCache.tokensIn, 5);
  assert.equal(malformedCache.tokensOut, 2);
  assert.equal(malformedCache.cacheReadTokens, 0);
  assert.equal(malformedCache.cacheCreationTokens, 0);
  assert.equal(malformedCache.models.length, 1);

  const mixed = aggregateKimiUsage([
    {
      type: "usage.record",
      usageScope: "turn",
      model: "kimi-code/k3",
      usage: { inputOther: 5, output: 2, inputCacheRead: -3 },
    },
    {
      type: "usage.record",
      usageScope: "turn",
      model: "kimi-code/k3",
      usage: { inputOther: 4, output: -1 },
    },
  ]);
  assert.equal(mixed.usageComplete, false);
  assert.equal(mixed.tokensIn, 5);
  assert.equal(mixed.tokensOut, 2);
  assert.equal(mixed.cacheReadTokens, 0);
});

test("KimicodeAdapter uses the isolated env-model channel and reports unknown USD cost", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-kimicode-adapter-"));
  const workspace = join(root, "workspace");
  const bin = join(root, "fake-kimi");
  const priorKey = process.env.KIMI_MODEL_API_KEY;
  const priorName = process.env.KIMI_MODEL_NAME;
  const priorBase = process.env.KIMI_MODEL_BASE_URL;
  const priorProvider = process.env.KIMI_MODEL_PROVIDER_TYPE;
  const priorMaxContext = process.env.KIMI_MODEL_MAX_CONTEXT_SIZE;
  const priorEffort = process.env.KIMI_MODEL_THINKING_EFFORT;
  process.env.KIMI_MODEL_API_KEY = "fake-kimi-api-key";
  delete process.env.KIMI_MODEL_NAME;
  delete process.env.KIMI_MODEL_BASE_URL;
  delete process.env.KIMI_MODEL_PROVIDER_TYPE;
  delete process.env.KIMI_MODEL_MAX_CONTEXT_SIZE;
  delete process.env.KIMI_MODEL_THINKING_EFFORT;
  await mkdir(workspace);

  await writeFile(
    bin,
    [
      "#!/bin/sh",
      "printf '%s\\n' \"$@\" > \"$PWD/argv.txt\"",
      "printf '%s\\n' \"$KIMI_MODEL_NAME\" \"$KIMI_MODEL_THINKING_EFFORT\" \"$KIMI_MODEL_MAX_CONTEXT_SIZE\" \"$KIMI_MODEL_BASE_URL\" \"$KIMI_MODEL_PROVIDER_TYPE\" > \"$PWD/model-env.txt\"",
      "cp \"$KIMI_CODE_HOME/config.toml\" \"$PWD/kimi-config.toml\"",
      "if [ -f \"$PWD/malformed-usage\" ]; then",
      "  mkdir -p \"$KIMI_CODE_HOME/sessions/test\"",
      "  printf '%s\\n' '{\"type\":\"usage.record\",\"usageScope\":\"turn\",\"model\":\"__kimi_env_model__\",\"usage\":{\"inputOther\":12,\"output\":4,\"inputCacheRead\":-9}}' > \"$KIMI_CODE_HOME/sessions/test/wire.jsonl\"",
      "elif [ ! -f \"$PWD/no-usage\" ]; then",
      "  mkdir -p \"$KIMI_CODE_HOME/sessions/test\"",
      "  printf '%s\\n' '{\"type\":\"usage.record\",\"usageScope\":\"turn\",\"model\":\"__kimi_env_model__\",\"usage\":{\"inputOther\":12,\"output\":4,\"inputCacheRead\":9,\"inputCacheCreation\":1}}' > \"$KIMI_CODE_HOME/sessions/test/wire.jsonl\"",
      "fi",
      "printf '%s\\n' '{\"role\":\"assistant\",\"content\":\"{\\\"success\\\":true,\\\"outputs\\\":[\\\"answer.txt\\\"]}\"}'",
      "if [ -f \"$PWD/fail\" ]; then exit 1; fi",
      "",
    ].join("\n"),
    "utf8",
  );
  await chmod(bin, 0o755);

  const adapter = new KimicodeAdapter({
    binPath: bin,
    model: "kimi-k3",
    baseUrl: "https://models.example.test/v1",
    providerType: "openai",
    extraArgs: ["--verbose"],
  });
  try {
    assert.deepEqual(adapter.settings, { effort: "max" });
    await adapter.describe();
    const result = await adapter.run({
      prompt: "solve it",
      workspaceDir: workspace,
      manifest: {} as never,
      instruction: {} as never,
      env: { runId: "test", logDir: join(root, "logs") },
      secrets: new SecretRegistry(),
    });

    assert.deepEqual((await readFile(join(workspace, "argv.txt"), "utf8")).trim().split("\n"), [
      "--verbose",
      "-m",
      "__kimi_env_model__",
      "-p",
      "solve it",
      "--output-format",
      "stream-json",
    ]);
    assert.equal(
      await readFile(join(workspace, "model-env.txt"), "utf8"),
      "kimi-k3\nmax\n1000000\nhttps://models.example.test/v1\nopenai\n",
    );
    const config = await readFile(join(workspace, "kimi-config.toml"), "utf8");
    assert.match(config, /enabled = true/);
    assert.match(config, /effort = "max"/);
    assert.doesNotMatch(config, /managed:kimi-code|moonshot_search|moonshot_fetch/);
    assert.equal(result.exitReason, "success");
    assert.equal(result.modelId, "kimi-k3");
    assert.deepEqual(result.completion, { success: true, outputs: ["answer.txt"] });
    assert.equal(result.tokensIn, 12);
    assert.equal(result.tokensOut, 4);
    assert.equal(result.cacheReadTokens, 9);
    assert.equal(result.cacheCreationTokens, 1);
    assert.deepEqual(result.models, [{
      modelId: "kimi-k3",
      tokensIn: 12,
      tokensOut: 4,
      cacheReadTokens: 9,
      cacheCreationTokens: 1,
    }]);
    assert.equal(result.costUsd, 0);
    assert.equal(result.costUsdAvailable, false);
    assert.equal(result.usageComplete, undefined, "journal usage remains priceable");

    process.env.KIMI_MODEL_PROVIDER_TYPE = "anthropic";
    process.env.KIMI_MODEL_THINKING_EFFORT = "high";
    await writeFile(join(workspace, "no-usage"), "", "utf8");
    const noUsage = await adapter.run({
      prompt: "solve it again",
      workspaceDir: workspace,
      manifest: {} as never,
      instruction: {} as never,
      env: { runId: "test-override", logDir: join(root, "logs-override") },
      secrets: new SecretRegistry(),
    });
    assert.equal(noUsage.usageComplete, false, "a missing usage journal is not a zero-token run");
    assert.equal(
      await readFile(join(workspace, "model-env.txt"), "utf8"),
      "kimi-k3\nhigh\n1000000\n\nanthropic\n",
    );

    assert.deepEqual(adapter.settings, { effort: "high" });
    assert.match(await readFile(join(workspace, "kimi-config.toml"), "utf8"), /effort = "high"/);

    await rm(join(workspace, "no-usage"));
    await writeFile(join(workspace, "malformed-usage"), "", "utf8");
    const malformed = await adapter.run({
      prompt: "run with malformed usage",
      workspaceDir: workspace,
      manifest: {} as never,
      instruction: {} as never,
      env: { runId: "test-malformed", logDir: join(root, "logs-malformed") },
      secrets: new SecretRegistry(),
    });
    assert.equal(malformed.exitReason, "success");
    assert.equal(malformed.tokensIn, 12);
    assert.equal(malformed.tokensOut, 4);
    assert.equal(malformed.cacheReadTokens, 0);
    assert.equal(malformed.usageComplete, false);
    assert.equal(malformed.models?.length, 1);

    await rm(join(workspace, "malformed-usage"));
    await writeFile(join(workspace, "fail"), "", "utf8");
    const failed = await adapter.run({
      prompt: "fail after usage",
      workspaceDir: workspace,
      manifest: {} as never,
      instruction: {} as never,
      env: { runId: "test-failure", logDir: join(root, "logs-failure") },
      secrets: new SecretRegistry(),
    });
    assert.equal(failed.exitReason, "agent_error");
    assert.equal(failed.tokensIn, 12, "completed-turn journal counters remain diagnostic");
    assert.equal(failed.usageComplete, false, "a nonzero run has no terminal journal proof");
  } finally {
    await adapter.dispose();
    if (priorKey === undefined) delete process.env.KIMI_MODEL_API_KEY;
    else process.env.KIMI_MODEL_API_KEY = priorKey;
    if (priorName === undefined) delete process.env.KIMI_MODEL_NAME;
    else process.env.KIMI_MODEL_NAME = priorName;
    if (priorBase === undefined) delete process.env.KIMI_MODEL_BASE_URL;
    else process.env.KIMI_MODEL_BASE_URL = priorBase;
    if (priorProvider === undefined) delete process.env.KIMI_MODEL_PROVIDER_TYPE;
    else process.env.KIMI_MODEL_PROVIDER_TYPE = priorProvider;
    if (priorMaxContext === undefined) delete process.env.KIMI_MODEL_MAX_CONTEXT_SIZE;
    else process.env.KIMI_MODEL_MAX_CONTEXT_SIZE = priorMaxContext;
    if (priorEffort === undefined) delete process.env.KIMI_MODEL_THINKING_EFFORT;
    else process.env.KIMI_MODEL_THINKING_EFFORT = priorEffort;
    await rm(root, { recursive: true, force: true });
  }
});

test("KimicodeAdapter refuses subscription-backed automation", async () => {
  const priorKey = process.env.KIMI_MODEL_API_KEY;
  const priorBase = process.env.KIMI_MODEL_BASE_URL;
  process.env.KIMI_MODEL_API_KEY = "fake-kimi-api-key";
  process.env.KIMI_MODEL_BASE_URL = "https://api.kimi.com/coding/v1";
  const adapter = new KimicodeAdapter();
  try {
    await assert.rejects(() => adapter.describe(), /subscription-backed.*cannot be used/);
  } finally {
    await adapter.dispose();
    if (priorKey === undefined) delete process.env.KIMI_MODEL_API_KEY;
    else process.env.KIMI_MODEL_API_KEY = priorKey;
    if (priorBase === undefined) delete process.env.KIMI_MODEL_BASE_URL;
    else process.env.KIMI_MODEL_BASE_URL = priorBase;
  }
});


test("KimicodeAdapter resumes the same session after an HTTP 524 and stops on quota errors", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-kimicode-524-"));
  const priorKey = process.env.KIMI_MODEL_API_KEY;
  const priorBackoff = process.env.METABENCH_KIMICODE_GATEWAY_BACKOFF_MS;
  process.env.KIMI_MODEL_API_KEY = "fake-kimi-api-key";
  process.env.METABENCH_KIMICODE_GATEWAY_BACKOFF_MS = "0";
  const gateway = join(root, "gateway-kimi");
  const quota = join(root, "quota-kimi");
  await writeFile(
    gateway,
    [
      "#!/bin/sh",
      "n=0",
      "if [ -f \"$PWD/attempts\" ]; then n=$(cat \"$PWD/attempts\"); fi",
      "n=$((n + 1))",
      "printf '%s\\n' \"$n\" > \"$PWD/attempts\"",
      "printf '%s\\n' \"$@\" > \"$PWD/argv-$n.txt\"",
      "printf '%s\\n' \"$KIMI_CODE_HOME\" >> \"$PWD/homes.txt\"",
      "if [ \"$n\" -eq 1 ]; then",
      "  printf '%s\\n' session > \"$KIMI_CODE_HOME/session-marker\"",
      "  printf '%s\\n' 'error: failed to run prompt: provider.api_error: 524 status code (no body)' >&2",
      "  exit 1",
      "fi",
      "if [ ! -f \"$KIMI_CODE_HOME/session-marker\" ]; then",
      "  printf '%s\\n' 'session home was replaced' >&2",
      "  exit 3",
      "fi",
      "mkdir -p \"$KIMI_CODE_HOME/sessions/test\"",
      "printf '%s\\n' '{\"type\":\"usage.record\",\"usageScope\":\"turn\",\"model\":\"__kimi_env_model__\",\"usage\":{\"inputOther\":3,\"output\":1,\"inputCacheRead\":2,\"inputCacheCreation\":0}}' > \"$KIMI_CODE_HOME/sessions/test/wire.jsonl\"",
      "printf '%s\\n' '{\"role\":\"assistant\",\"content\":\"{\\\"success\\\":true,\\\"outputs\\\":[\\\"model.ldr\\\"]}\"}'",
      "exit 0",
      "",
    ].join("\n"),
    "utf8",
  );
  await writeFile(
    quota,
    [
      "#!/bin/sh",
      "n=0",
      "if [ -f \"$PWD/attempts\" ]; then n=$(cat \"$PWD/attempts\"); fi",
      "n=$((n + 1))",
      "printf '%s\\n' \"$n\" > \"$PWD/attempts\"",
      "printf '%s\\n' 'error: failed to run prompt: provider.rate_limit: 429 Your credit balance is running low' >&2",
      "exit 1",
      "",
    ].join("\n"),
    "utf8",
  );
  await chmod(gateway, 0o755);
  await chmod(quota, 0o755);

  const gatewayWorkspace = join(root, "gateway-workspace");
  const quotaWorkspace = join(root, "quota-workspace");
  await mkdir(gatewayWorkspace);
  await mkdir(quotaWorkspace);
  const gatewayAdapter = new KimicodeAdapter({
    binPath: gateway,
    model: "kimi-k3",
    baseUrl: "https://models.example.test/v1",
    providerType: "openai",
    extraArgs: ["--verbose"],
  });
  const quotaAdapter = new KimicodeAdapter({
    binPath: quota,
    model: "kimi-k3",
    baseUrl: "https://models.example.test/v1",
    providerType: "openai",
  });
  try {
    await gatewayAdapter.describe();
    const resumed = await gatewayAdapter.run({
      prompt: "solve it",
      workspaceDir: gatewayWorkspace,
      manifest: {} as never,
      instruction: {} as never,
      env: { runId: "gateway", logDir: join(root, "gateway-logs") },
      secrets: new SecretRegistry(),
    });
    assert.equal(await readFile(join(gatewayWorkspace, "attempts"), "utf8"), "2\n");
    assert.deepEqual((await readFile(join(gatewayWorkspace, "argv-1.txt"), "utf8")).trim().split("\n"), [
      "--verbose",
      "-m",
      "__kimi_env_model__",
      "-p",
      "solve it",
      "--output-format",
      "stream-json",
    ]);
    assert.deepEqual((await readFile(join(gatewayWorkspace, "argv-2.txt"), "utf8")).trim().split("\n"), [
      "--verbose",
      "--continue",
      "-m",
      "__kimi_env_model__",
      "-p",
      KIMI_GATEWAY_RESUME_PROMPT,
      "--output-format",
      "stream-json",
    ]);
    const homes = (await readFile(join(gatewayWorkspace, "homes.txt"), "utf8")).trim().split("\n");
    assert.equal(homes.length, 2);
    assert.equal(homes[0], homes[1]);
    assert.equal(resumed.exitReason, "success");
    assert.deepEqual(resumed.completion, { success: true, outputs: ["model.ldr"] });
    assert.equal(resumed.tokensIn, 3);
    assert.match(
      await readFile(join(root, "gateway-logs", "kimicode.stderr.log"), "utf8"),
      /HTTP 524 from the provider; resuming the same session/,
    );

    await quotaAdapter.describe();
    const stopped = await quotaAdapter.run({
      prompt: "solve it",
      workspaceDir: quotaWorkspace,
      manifest: {} as never,
      instruction: {} as never,
      env: { runId: "quota", logDir: join(root, "quota-logs") },
      secrets: new SecretRegistry(),
    });
    assert.equal(await readFile(join(quotaWorkspace, "attempts"), "utf8"), "1\n");
    assert.equal(stopped.exitReason, "agent_error");
    assert.doesNotMatch(
      await readFile(join(root, "quota-logs", "kimicode.stderr.log"), "utf8"),
      /resuming the same session/,
    );
  } finally {
    await gatewayAdapter.dispose();
    await quotaAdapter.dispose();
    if (priorKey === undefined) delete process.env.KIMI_MODEL_API_KEY;
    else process.env.KIMI_MODEL_API_KEY = priorKey;
    if (priorBackoff === undefined) delete process.env.METABENCH_KIMICODE_GATEWAY_BACKOFF_MS;
    else process.env.METABENCH_KIMICODE_GATEWAY_BACKOFF_MS = priorBackoff;
    await rm(root, { recursive: true, force: true });
  }
});

test("KimicodeAdapter resumes HTTP 520 using only the remaining agent deadline", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-kimicode-520-"));
  const priorKey = process.env.KIMI_MODEL_API_KEY;
  const priorBackoff = process.env.METABENCH_KIMICODE_GATEWAY_BACKOFF_MS;
  process.env.KIMI_MODEL_API_KEY = "fake-kimi-api-key";
  process.env.METABENCH_KIMICODE_GATEWAY_BACKOFF_MS = "1";
  const gateway = join(root, "gateway-kimi");
  await writeFile(
    gateway,
    [
      "#!/bin/sh",
      "n=0",
      "if [ -f \"$PWD/attempts\" ]; then n=$(cat \"$PWD/attempts\"); fi",
      "n=$((n + 1))",
      "printf '%s\\n' \"$n\" > \"$PWD/attempts\"",
      "printf '%s\\n' \"$@\" > \"$PWD/argv-$n.txt\"",
      "printf '%s\\n' \"$KIMI_CODE_HOME\" >> \"$PWD/homes.txt\"",
      "if [ \"$n\" -eq 1 ]; then",
      "  printf '%s\\n' session > \"$KIMI_CODE_HOME/session-marker\"",
      "  if [ -f \"$PWD/slow\" ]; then sleep 1.2; fi",
      "  printf '%s\\n' 'error: failed to run prompt: provider.api_error: 520 status code (no body)' >&2",
      "  exit 1",
      "fi",
      "if [ ! -f \"$KIMI_CODE_HOME/session-marker\" ]; then",
      "  printf '%s\\n' 'session home was replaced' >&2",
      "  exit 3",
      "fi",
      "if [ -f \"$PWD/slow\" ]; then sleep 1.2; fi",
      "mkdir -p \"$KIMI_CODE_HOME/sessions/test\"",
      "printf '%s\\n' '{\"type\":\"usage.record\",\"usageScope\":\"turn\",\"model\":\"__kimi_env_model__\",\"usage\":{\"inputOther\":3,\"output\":1,\"inputCacheRead\":2,\"inputCacheCreation\":0}}' > \"$KIMI_CODE_HOME/sessions/test/wire.jsonl\"",
      "printf '%s\\n' '{\"role\":\"assistant\",\"content\":\"{\\\"success\\\":true,\\\"outputs\\\":[\\\"model.ldr\\\"]}\"}'",
      "exit 0",
      "",
    ].join("\n"),
    "utf8",
  );
  await chmod(gateway, 0o755);
  await mkdir(join(root, "recovery-workspace"));
  await mkdir(join(root, "deadline-workspace"));
  await writeFile(join(root, "deadline-workspace", "slow"), "", "utf8");
  const adapter = new KimicodeAdapter({
    binPath: gateway,
    model: "kimi-k3",
    baseUrl: "https://models.example.test/v1",
    providerType: "openai",
  });
  const run = (label: "recovery" | "deadline", agentTimeoutMs: number) => adapter.run({
    prompt: "solve it",
    workspaceDir: join(root, `${label}-workspace`),
    manifest: {} as never,
    instruction: {} as never,
    env: { runId: label, logDir: join(root, `${label}-logs`), agentTimeoutMs },
    secrets: new SecretRegistry(),
  });
  try {
    await adapter.describe();
    const recovered = await run("recovery", 5_000);
    assert.equal(
      recovered.exitReason,
      "success",
      await readFile(join(root, "recovery-logs", "kimicode.stderr.log"), "utf8"),
    );
    assert.deepEqual(recovered.completion, { success: true, outputs: ["model.ldr"] });
    assert.equal(await readFile(join(root, "recovery-workspace", "attempts"), "utf8"), "2\n");
    assert.deepEqual((await readFile(join(root, "recovery-workspace", "argv-2.txt"), "utf8")).trim().split("\n"), [
      "--continue",
      "-m",
      "__kimi_env_model__",
      "-p",
      KIMI_GATEWAY_RESUME_PROMPT,
      "--output-format",
      "stream-json",
    ]);
    assert.match(
      await readFile(join(root, "recovery-logs", "kimicode.stderr.log"), "utf8"),
      /HTTP 520 from the provider; resuming the same session/,
    );

    const stopped = await run("deadline", 2_000);
    assert.equal(stopped.exitReason, "agent_error");
    assert.equal(await readFile(join(root, "deadline-workspace", "attempts"), "utf8"), "2\n");
    assert.match(
      (await readFile(join(root, "deadline-workspace", "argv-2.txt"), "utf8")),
      /^--continue$/m,
    );
    const stoppedLog = await readFile(join(root, "deadline-logs", "kimicode.stderr.log"), "utf8");
    assert.match(stoppedLog, /HTTP 520 from the provider; resuming the same session/);
    assert.match(stoppedLog, /agent timed out after 2s/);
    for (const label of ["recovery", "deadline"]) {
      const homes = (await readFile(join(root, `${label}-workspace`, "homes.txt"), "utf8")).trim().split("\n");
      assert.equal(homes.length, 2);
      assert.equal(homes[0], homes[1]);
    }
  } finally {
    await adapter.dispose();
    if (priorKey === undefined) delete process.env.KIMI_MODEL_API_KEY;
    else process.env.KIMI_MODEL_API_KEY = priorKey;
    if (priorBackoff === undefined) delete process.env.METABENCH_KIMICODE_GATEWAY_BACKOFF_MS;
    else process.env.METABENCH_KIMICODE_GATEWAY_BACKOFF_MS = priorBackoff;
    await rm(root, { recursive: true, force: true });
  }
});

test("KimicodeAdapter records explicit max thinking or a validated environment override", async () => {
  assert.deepEqual(new KimicodeAdapter({ env: {} }).settings, { effort: "max" });
  for (const effort of ["low", "medium", "high", "xhigh", "max"]) {
    assert.deepEqual(new KimicodeAdapter({ env: { KIMI_MODEL_THINKING_EFFORT: effort } }).settings, { effort });
  }
  for (const effort of ["", " ", "auto", "off", "none", "ultra", "private-env-token"]) {
    assert.throws(() => new KimicodeAdapter({ env: { KIMI_MODEL_THINKING_EFFORT: effort } }), (error: Error) => {
      assert.match(error.message, /effort/i);
      assert.doesNotMatch(error.message, /private-env-token/);
      return true;
    });
  }
  for (const extraArgs of [["--config", "private-config-token"], ["--no-thinking"], ["--effort", "high"]]) {
    assert.throws(() => new KimicodeAdapter({ env: {}, extraArgs }), /effort/i);
  }
  const sourceEnv: NodeJS.ProcessEnv = {};
  const adapter = new KimicodeAdapter({ env: sourceEnv });
  sourceEnv.KIMI_MODEL_THINKING_EFFORT = "private-env-token";
  await assert.rejects(() => adapter.describe({ network: { mode: "none" } }), (error: Error) => {
    assert.match(error.message, /effort/i);
    assert.doesNotMatch(error.message, /private-env-token/);
    return true;
  });
});
