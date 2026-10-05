import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodexAdapter, normalizeCodexUsage } from "../adapters/codex.js";
import { SecretRegistry } from "../adapters/secrets.js";

test("normalizeCodexUsage splits total input into non-cached plus cache read", () => {
  const usage = normalizeCodexUsage({
    input_tokens: 230626,
    cached_input_tokens: 201216,
    output_tokens: 3677,
    reasoning_output_tokens: 913,
  });

  assert.deepEqual(usage, {
    tokensIn: 29410,
    totalInputTokens: 230626,
    tokensOut: 3677,
    cacheReadTokens: 201216,
    reasoningTokens: 913,
  });
});

test("normalizeCodexUsage clamps malformed cached totals instead of going negative", () => {
  assert.deepEqual(normalizeCodexUsage({ input_tokens: 100, cached_input_tokens: 150 }), {
    tokensIn: 0,
    totalInputTokens: 100,
    cacheReadTokens: 150,
  });
});

test("normalizeCodexUsage ignores negative and non-finite counters", () => {
  assert.deepEqual(normalizeCodexUsage({
    input_tokens: -1,
    cached_input_tokens: -2,
    output_tokens: Number.POSITIVE_INFINITY,
    reasoning_output_tokens: Number.NaN,
  }), {});
});

test("CodexAdapter rejects secret-bearing config before any launch can expose argv", () => {
  assert.throws(
    () => new CodexAdapter({
      extensions: { config: { api_key: "fake-literal-secret", model_reasoning_effort: "high" } },
    }),
    /environment-variable reference/,
  );
});

function fakeCodexBinScript(
  opts: {
    failOnLogin?: boolean;
    crashStream?: boolean;
    malformedUsage?: boolean;
    events?: Record<string, unknown>[];
    exitCode?: number;
    hang?: boolean;
  } = {},
): string {
  const loginBranch = opts.failOnLogin
    ? [
        'if [ "$1" = "login" ]; then',
        '  printf "login must not run when auth.json is present\\n" >&2',
        "  exit 1",
        "fi",
      ]
    : [
        'if [ "$1" = "login" ]; then',
        '  printf \'%s\\n\' "$@" > "$CODEX_HOME/login-argv.txt"',
        // ≥12 non-trivial bytes so registerCredentialFile can scrub safely.
        '  printf \'{"tokens":{"access_token":"api-key-login-access-token-fixture"}}\\n\' > "$CODEX_HOME/auth.json"',
        "  exit 0",
        "fi",
      ];
  // A crashStream run dies before the terminal turn.completed usage event.
  const streamBranch = opts.events
    ? opts.events.map((event) => `printf '%s\\n' '${JSON.stringify(event)}'`)
    : opts.crashStream
    ? ["exit 1"]
    : opts.malformedUsage
      ? [
          "printf '%s\\n' '{\"type\":\"turn.completed\",\"usage\":{\"input_tokens\":100,\"cached_input_tokens\":150,\"output_tokens\":1,\"reasoning_output_tokens\":1}}'",
        ]
    : [
        "printf '%s\\n' '{\"type\":\"turn.completed\",\"usage\":{\"input_tokens\":10,\"cached_input_tokens\":2,\"output_tokens\":3,\"reasoning_output_tokens\":1}}'",
      ];
  return [
    "#!/bin/sh",
    ...loginBranch,
    'if [ "$1" = "plugin" ] && [ "$2" = "list" ]; then',
    '  printf \'{"installed":[]}\\n\'',
    "  exit 0",
    "fi",
    'printf \'%s\\n\' "$@" > "$PWD/argv.txt"',
    // Trailing END marker so empty OPENAI_API_KEY lines survive .trim() in asserts.
    'printf \'%s\\n\' "$CODEX_HOME" "$OPENAI_API_KEY" "$CODEX_ACCESS_TOKEN" "END" > "$PWD/env.txt"',
    'if [ -f "$CODEX_HOME/auth.json" ]; then printf \'has-auth\\n\' > "$PWD/auth-state.txt"; else printf \'no-auth\\n\' > "$PWD/auth-state.txt"; fi',
    'out=""',
    'prev=""',
    'for a in "$@"; do',
    '  if [ "$prev" = "--output-last-message" ]; then out="$a"; fi',
    '  prev="$a"',
    "done",
    'if [ -n "$out" ]; then printf \'{"success":true,"outputs":["answer.txt"]}\\n\' > "$out"; fi',
    ...streamBranch,
    ...(opts.hang ? ["exec sleep 5"] : []),
    ...(opts.exitCode === undefined ? [] : [`exit ${opts.exitCode}`]),
    "",
  ].join("\n");
}

function adapterRunInput(workspace: string, logDir: string) {
  return {
    prompt: "solve the task",
    workspaceDir: workspace,
    manifest: {
      schema: "metabench/benchmark/v1",
      suite: "examples",
      id: "sha256-node",
      name: "sha256-node",
      instruction: {
        path: "instruction.md",
        output: { files: ["answer.txt"] },
      },
      judge: { command: ["true"] },
    } as never,
    instruction: {
      path: "instruction.md",
      output: { files: ["answer.txt"] },
    } as never,
    env: { runId: "test", logDir },
    secrets: new SecretRegistry(),
  };
}

test("CodexAdapter falls back to OPENAI_API_KEY when no file-backed login exists", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-codex-api-fallback-"));
  const workspace = join(root, "workspace");
  const logDir = join(root, "logs");
  const emptyHome = join(root, "empty-codex-home");
  const bin = join(root, "fake-codex");
  const priorKey = process.env.OPENAI_API_KEY;
  const priorHome = process.env.METABENCH_CODEX_HOME;
  process.env.OPENAI_API_KEY = "fake-openai-api-key";
  process.env.METABENCH_CODEX_HOME = emptyHome;
  await mkdir(workspace);
  await mkdir(logDir);
  await mkdir(emptyHome);
  await writeFile(bin, fakeCodexBinScript(), "utf8");
  await chmod(bin, 0o755);

  const adapter = new CodexAdapter({
    extensions: { config: { model_reasoning_effort: "high" } },
    binPath: bin,
    model: "gpt-5.6-sol",
  });

  try {
    await adapter.describe();
    const result = await adapter.run(adapterRunInput(workspace, logDir));

    const envLines = (await readFile(join(workspace, "env.txt"), "utf8")).trim().split("\n");
    assert.ok(envLines[0] && envLines[0].length > 0, "CODEX_HOME set");
    assert.equal(envLines[1], "fake-openai-api-key");
    assert.equal(envLines[3], "END");
    // Empty operator home + env token => login must seed auth.json into CODEX_HOME.
    assert.equal((await readFile(join(workspace, "auth-state.txt"), "utf8")).trim(), "has-auth");
    assert.equal(result.exitReason, "success");
    assert.equal(result.tokensIn, 8);
    assert.equal(result.tokensOut, 3);
    assert.equal(result.cacheReadTokens, 2);
    // Codex never reports a dollar cost: the zero is a placeholder, flagged.
    assert.equal(result.costUsd, 0);
    assert.equal(result.costUsdAvailable, false);
    assert.equal(result.usageComplete, undefined, "terminal usage remains priceable");
  } finally {
    await adapter.dispose();
    if (priorKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = priorKey;
    if (priorHome === undefined) delete process.env.METABENCH_CODEX_HOME;
    else process.env.METABENCH_CODEX_HOME = priorHome;
    await rm(root, { recursive: true, force: true });
  }
});

test("CodexAdapter retains explicit extra-argument settings from describe through run", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-codex-settings-"));
  const workspace = join(root, "workspace");
  const logDir = join(root, "logs");
  const emptyHome = join(root, "empty-home");
  const bin = join(root, "fake-codex");
  const priorKey = process.env.OPENAI_API_KEY;
  const priorHome = process.env.METABENCH_CODEX_HOME;
  process.env.OPENAI_API_KEY = "fake-openai-api-key";
  process.env.METABENCH_CODEX_HOME = emptyHome;
  await mkdir(workspace);
  await mkdir(logDir);
  await mkdir(emptyHome);
  await writeFile(bin, fakeCodexBinScript(), "utf8");
  await chmod(bin, 0o755);
  const adapter = new CodexAdapter({
    extensions: { config: { model_reasoning_effort: "high" } },
    binPath: bin, model: "gpt-6-astra",
    extraArgs: ["--config", 'model_reasoning_effort="ultra"', "--enable", "ultracode", "--disable", "ultracode"],
  });
  try {
    await adapter.describe();
    assert.deepEqual(adapter.plugins?.settings, { effort: "ultra", ultracode: false });
    const result = await adapter.run(adapterRunInput(workspace, logDir));
    assert.deepEqual(result.plugins?.settings, adapter.plugins?.settings);
    const configDigest = createHash("sha256").update(JSON.stringify({ model_reasoning_effort: "high" })).digest("hex");
    assert.equal(result.plugins?.config_sha256, configDigest, "Extra arguments do not change the original config digest");
    assert.equal(result.exitReason, "success");
  } finally {
    await adapter.dispose();
    if (priorKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = priorKey;
    if (priorHome === undefined) delete process.env.METABENCH_CODEX_HOME;
    else process.env.METABENCH_CODEX_HOME = priorHome;
    await rm(root, { recursive: true, force: true });
  }
});

test("CodexAdapter prefers file-backed login over OPENAI_API_KEY", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-codex-file-auth-"));
  const workspace = join(root, "workspace");
  const logDir = join(root, "logs");
  const fileHome = join(root, "codex-home");
  const bin = join(root, "fake-codex");
  const priorKey = process.env.OPENAI_API_KEY;
  const priorHome = process.env.METABENCH_CODEX_HOME;
  // Even with an API key present, auth.json must win and the key must not be forwarded.
  process.env.OPENAI_API_KEY = "must-not-be-forwarded";
  process.env.METABENCH_CODEX_HOME = fileHome;
  await mkdir(workspace);
  await mkdir(logDir);
  await mkdir(fileHome);
  await writeFile(
    join(fileHome, "auth.json"),
    JSON.stringify({
      // Secret scrubber requires ≥12 non-trivial UTF-8 bytes for credential values.
      tokens: {
        access_token: "chatgpt-plan-access-token-fixture",
        refresh_token: "chatgpt-plan-refresh-token-fixture",
      },
    }) + "\n",
    "utf8",
  );
  await writeFile(bin, fakeCodexBinScript({ failOnLogin: true }), "utf8");
  await chmod(bin, 0o755);

  const adapter = new CodexAdapter({
    extensions: { config: { model_reasoning_effort: "high" } },
    binPath: bin,
    model: "gpt-5.6-sol",
  });

  try {
    await adapter.describe();
    const result = await adapter.run(adapterRunInput(workspace, logDir));

    const envLines = (await readFile(join(workspace, "env.txt"), "utf8")).trim().split("\n");
    assert.ok(envLines[0] && envLines[0].length > 0, "CODEX_HOME set");
    assert.equal(envLines[1], "", "OPENAI_API_KEY must not be forwarded when auth.json exists");
    assert.equal(envLines[3], "END");
    assert.equal((await readFile(join(workspace, "auth-state.txt"), "utf8")).trim(), "has-auth");
    assert.equal(result.exitReason, "success");
  } finally {
    await adapter.dispose();
    if (priorKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = priorKey;
    if (priorHome === undefined) delete process.env.METABENCH_CODEX_HOME;
    else process.env.METABENCH_CODEX_HOME = priorHome;
    await rm(root, { recursive: true, force: true });
  }
});

test("CodexAdapter flags missing or relationally invalid terminal usage", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-codex-crash-"));
  const workspace = join(root, "workspace");
  const logDir = join(root, "logs");
  const emptyHome = join(root, "empty-codex-home");
  const bin = join(root, "fake-codex");
  const priorKey = process.env.OPENAI_API_KEY;
  const priorHome = process.env.METABENCH_CODEX_HOME;
  process.env.OPENAI_API_KEY = "fake-openai-api-key";
  process.env.METABENCH_CODEX_HOME = emptyHome;
  await mkdir(workspace);
  await mkdir(logDir);
  await mkdir(emptyHome);
  await writeFile(bin, fakeCodexBinScript({ crashStream: true }), "utf8");
  await chmod(bin, 0o755);

  const adapter = new CodexAdapter({
    binPath: bin,
    model: "gpt-5.6-sol",
    extensions: { config: { model_reasoning_effort: "high" } },
  });

  try {
    await adapter.describe();
    const result = await adapter.run(adapterRunInput(workspace, logDir));

    assert.equal(result.exitReason, "agent_error");
    assert.equal(result.tokensIn, 0);
    assert.equal(result.tokensOut, 0);
    assert.equal(result.costUsd, 0);
    assert.equal(result.costUsdAvailable, false);
    assert.equal(result.usageComplete, false);

    const malformedLogDir = join(root, "logs-malformed");
    await mkdir(malformedLogDir);
    await writeFile(bin, fakeCodexBinScript({ malformedUsage: true }), "utf8");
    const malformed = await adapter.run(adapterRunInput(workspace, malformedLogDir));
    assert.equal(malformed.exitReason, "success");
    assert.equal(malformed.tokensIn, 0);
    assert.equal(malformed.tokensOut, 1);
    assert.equal(malformed.cacheReadTokens, 150);
    assert.equal(malformed.extra?.reasoning_output_tokens, 1);
    assert.equal(malformed.usageComplete, false);
  } finally {
    await adapter.dispose();
    if (priorKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = priorKey;
    if (priorHome === undefined) delete process.env.METABENCH_CODEX_HOME;
    else process.env.METABENCH_CODEX_HOME = priorHome;
    await rm(root, { recursive: true, force: true });
  }
});

test("CodexAdapter recovers stream errors only when a later turn completes cleanly", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-codex-reconnect-"));
  const workspace = join(root, "workspace");
  const emptyHome = join(root, "empty-codex-home");
  const bin = join(root, "fake-codex");
  const priorKey = process.env.OPENAI_API_KEY;
  const priorHome = process.env.METABENCH_CODEX_HOME;
  process.env.OPENAI_API_KEY = "fake-openai-api-key";
  process.env.METABENCH_CODEX_HOME = emptyHome;
  await mkdir(workspace);
  await mkdir(emptyHome);
  await writeFile(bin, fakeCodexBinScript(), "utf8");
  await chmod(bin, 0o755);

  const completed = {
    type: "turn.completed",
    usage: { input_tokens: 10, cached_input_tokens: 2, output_tokens: 3 },
  };
  const error = { type: "error", message: "Reconnecting... websocket closed before response.completed" };
  const failed = { type: "turn.failed", error: { message: "request failed" } };
  const cases = [
    { name: "recovered reconnect", events: [error, error, completed], expected: "success" },
    { name: "recovered failed turn", events: [failed, completed], expected: "success" },
    { name: "completion without usage", events: [error, { type: "turn.completed" }], expected: "success", incomplete: true },
    { name: "trailing error", events: [completed, error], expected: "agent_error" },
    { name: "trailing failed turn", events: [completed, failed], expected: "agent_error" },
    { name: "unrecovered error", events: [error], expected: "agent_error", incomplete: true },
    { name: "nonzero exit", events: [error, completed], exitCode: 1, expected: "agent_error" },
    { name: "timeout", events: [error, completed], hang: true, expected: "agent_error", incomplete: true },
  ];
  const adapter = new CodexAdapter({
    binPath: bin,
    model: "gpt-6-astra",
    extensions: { config: { model_reasoning_effort: "high" } },
  });

  try {
    await adapter.describe();
    for (const [index, scenario] of cases.entries()) {
      const logDir = join(root, `logs-${index}`);
      await mkdir(logDir);
      await writeFile(bin, fakeCodexBinScript(scenario), "utf8");
      const input = adapterRunInput(workspace, logDir);
      const result = await adapter.run({
        ...input,
        env: { ...input.env, ...(scenario.hang ? { agentTimeoutMs: 2000 } : {}) },
      });
      assert.equal(result.exitReason, scenario.expected, scenario.name);
      assert.equal(result.usageComplete, scenario.incomplete ? false : undefined, scenario.name);
      assert.equal(result.completion?.success, true, scenario.name);
      if (scenario.hang) assert.match(result.completionErrors?.[0] ?? "", /timed out/);
    }
  } finally {
    await adapter.dispose();
    if (priorKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = priorKey;
    if (priorHome === undefined) delete process.env.METABENCH_CODEX_HOME;
    else process.env.METABENCH_CODEX_HOME = priorHome;
    await rm(root, { recursive: true, force: true });
  }
});
