import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { access, chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodexAdapter, normalizeCodexUsage } from "../adapters/codex.js";
import { readCodexNativeUsage } from "../adapters/codex-usage.js";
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
    rollouts?: Record<string, string>;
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
    ...Object.entries(opts.rollouts ?? {}).flatMap(([name, content]) => [
      'mkdir -p "$CODEX_HOME/sessions/2026/10/13"',
      `cat > "$CODEX_HOME/sessions/2026/10/13/rollout-${name}.jsonl" <<'ROLLOUT_FIXTURE'`,
      content,
      "ROLLOUT_FIXTURE",
    ]),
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
    assert.equal(JSON.parse(await readFile(join(logDir, "codex-usage.json"), "utf8")).usageComplete,
      false, "a complete stdout fallback cannot claim an empty native sidecar is complete");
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

const jsonl = (...records: unknown[]) => records.map((record) => JSON.stringify(record)).join("\n") + "\n";
const nativeMeta = (id = "main", parent?: string) => ({ type: "session_meta", payload: {
  id, ...(parent ? { source: { subagent: { thread_spawn: { parent_thread_id: parent } } } } : { source: "exec" }),
  instructions: "private prompt must never be preserved",
} });
const nativeContext = (turnId: string, model = "gpt-6-astra") => ({ type: "turn_context", payload: {
  turn_id: turnId, model, developer_instructions: "private developer context",
} });
const nativeTask = (turnId: string, type = "task_complete") => ({ type: "event_msg", payload: { type, turn_id: turnId } });
const nativeResponse = (thread: string, turn: string, response: string, input = 100, cached = 40, output = 20) => ({
  type: "token_usage_record", payload: { thread_id: thread, turn_id: turn, response_id: response,
    usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output, reasoning_output_tokens: 5 },
    turn_token_usage: { input_tokens: 900_000, output_tokens: 80_000 },
    thread_token_usage: { input_tokens: 1_900_000, output_tokens: 180_000 },
  },
});

async function nativeFixture(action: (root: string, sessions: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "metabench-native-codex-usage-"));
  const sessions = join(root, "sessions", "2026", "10", "13");
  await mkdir(sessions, { recursive: true });
  try { await action(root, sessions); } finally { await rm(root, { recursive: true, force: true }); }
}

test("native Codex usage counts response deltas once, excludes copied ancestors and cumulative checkpoints, and attributes models", async () => {
  await nativeFixture(async (root, sessions) => {
    const main = jsonl(nativeMeta(), nativeContext("turn-main"), nativeResponse("main", "turn-main", "response-main"),
      nativeContext("turn-second", "gpt-6.1-sol"), nativeResponse("main", "turn-second", "response-second", 80, 20, 10),
      { type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 900_000 } } } });
    await writeFile(join(sessions, "rollout-main.jsonl"), main);
    await writeFile(join(sessions, "rollout-main-duplicate.jsonl"), main);
    await writeFile(join(sessions, "rollout-child.jsonl"), jsonl(
      nativeMeta("child", "main"), nativeMeta(), nativeContext("turn-main"), nativeResponse("main", "turn-main", "response-main"),
      nativeContext("turn-child", "gpt-6-luna"), nativeResponse("child", "turn-child", "response-child", 50, 40, 6),
      nativeResponse("child", "turn-child", "response-child", 50, 40, 6),
      nativeTask("turn-child"),
    ));
    const usage = await readCodexNativeUsage(root, { mainThreadId: "main", defaultModel: "gpt-6-astra" });
    assert.deepEqual(usage.main, { tokensIn: 120, tokensOut: 30, cacheReadTokens: 60, reasoningTokens: 10 });
    assert.deepEqual(usage.children, { tokensIn: 10, tokensOut: 6, cacheReadTokens: 40, reasoningTokens: 5 });
    assert.equal(usage.responses.length, 3);
    assert.equal(usage.usageComplete, true);
    assert.deepEqual(usage.models.map((m) => [m.modelId, m.tokensIn, m.tokensOut, m.cacheReadTokens]), [
      ["gpt-6-astra", 60, 20, 40], ["gpt-6-luna", 10, 6, 40], ["gpt-6.1-sol", 60, 10, 20],
    ]);
    assert.doesNotMatch(JSON.stringify(usage), /private|instructions|token_count|turn_token_usage|thread_token_usage/);
  });
});

test("native Codex usage preserves known counters and marks malformed, truncated, oversized, symlink and missing logs partial", async () => {
  await nativeFixture(async (root, sessions) => {
    await writeFile(join(sessions, "rollout-main.jsonl"), jsonl(nativeMeta(), nativeContext("turn-main"),
      nativeResponse("main", "turn-main", "response-main")) + '{"type":"token_usage_record","payload":');
    await writeFile(join(root, "outside.jsonl"), jsonl(nativeMeta("outside"), nativeContext("turn-outside"),
      nativeResponse("outside", "turn-outside", "response-outside", 90_000, 0, 30_000)));
    await symlink(join(root, "outside.jsonl"), join(sessions, "rollout-linked.jsonl"));
    await writeFile(join(sessions, "rollout-large.jsonl"), jsonl(nativeMeta(), nativeContext("turn-main"))
      + JSON.stringify({ type: "response_item", payload: { content: "x".repeat(1024 * 1024 + 1) } }) + "\n"
      + jsonl(nativeResponse("main", "turn-main", "response-after-large")));
    const usage = await readCodexNativeUsage(root, { mainThreadId: "main" });
    assert.equal(usage.main.tokensIn, 120);
    assert.equal(usage.main.tokensOut, 40);
    assert.equal(usage.usageComplete, false);
    assert.ok(usage.issues.includes("malformed_rollout_record"));
    assert.ok(usage.issues.includes("symlink_rollout"));
    assert.ok(usage.issues.includes("oversized_rollout_record"));
    assert.ok(!usage.responses.some((response) => response.threadId === "outside"));
    const missing = await readCodexNativeUsage(join(root, "missing"));
    assert.equal(missing.main.tokensIn, 0);
    assert.equal(missing.usageComplete, false);
  });
});

test("native Codex usage rejects ambiguous threads and invalid delta identifiers instead of inventing totals", async () => {
  await nativeFixture(async (root, sessions) => {
    await writeFile(join(sessions, "rollout-main.jsonl"), jsonl(nativeMeta(), nativeContext("turn-main"),
      nativeResponse("main", "turn-main", "response-main"),
      { type: "token_usage_record", payload: { thread_id: "main", turn_id: "turn-main", usage: { input_tokens: 500, output_tokens: 100 } } }));
    await writeFile(join(sessions, "rollout-other.jsonl"), jsonl(nativeMeta("unrelated"), nativeContext("turn-other"),
      nativeResponse("unrelated", "turn-other", "response-other")));
    const usage = await readCodexNativeUsage(root, { mainThreadId: "main" });
    assert.equal(usage.main.tokensIn, 60);
    assert.equal(usage.children.tokensIn, 0);
    assert.equal(usage.usageComplete, false);
    assert.ok(usage.issues.includes("invalid_response_usage"));
    assert.ok(usage.issues.includes("unlinked_thread"));
    const ambiguous = await readCodexNativeUsage(root);
    assert.equal(ambiguous.responses.length, 0);
    assert.equal(ambiguous.usageComplete, false);
  });
});

async function adapterNativeFixture(action: (context: {
  root: string; workspace: string; logDir: string; bin: string; adapter: CodexAdapter;
}) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "metabench-codex-native-adapter-"));
  const workspace = join(root, "workspace");
  const logDir = join(root, "logs");
  const home = join(root, "operator-home");
  const bin = join(root, "fake-codex");
  await mkdir(workspace); await mkdir(logDir); await mkdir(home);
  await writeFile(join(home, "auth.json"), JSON.stringify({ tokens: { access_token: "native-fixture-secret-token" } }));
  const names = ["METABENCH_CODEX_HOME", "METABENCH_CODEX_PERSIST_AUTH"] as const;
  const previous = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  process.env.METABENCH_CODEX_HOME = home;
  delete process.env.METABENCH_CODEX_PERSIST_AUTH;
  await writeFile(bin, fakeCodexBinScript({ failOnLogin: true }), { mode: 0o755 });
  const adapter = new CodexAdapter({ binPath: bin, model: "gpt-6-astra", extensions: { config: { model_reasoning_effort: "high" } } });
  try { await adapter.describe(); await action({ root, workspace, logDir, bin, adapter }); }
  finally {
    await adapter.dispose();
    for (const name of names) {
      if (previous[name] === undefined) delete process.env[name]; else process.env[name] = previous[name];
    }
    await rm(root, { recursive: true, force: true });
  }
}

test("CodexAdapter timeout preserves two native responses without turn.completed and deletes the credential home", async () => {
  await adapterNativeFixture(async ({ workspace, logDir, bin, adapter }) => {
    await writeFile(bin, fakeCodexBinScript({ failOnLogin: true, hang: true,
      events: [{ type: "thread.started", thread_id: "main" }],
      rollouts: { main: jsonl(nativeMeta(), nativeContext("turn-main"),
        { type: "response_item", payload: { tool_input: "native-fixture-secret-token", prompt: "private prompt" } },
        nativeResponse("main", "turn-main", "response-one"), nativeResponse("main", "turn-main", "response-two", 80, 20, 10)) },
    }));
    const input = adapterRunInput(workspace, logDir);
    const result = await adapter.run({ ...input, env: { ...input.env, agentTimeoutMs: 1000 } });
    assert.equal(result.exitReason, "agent_error");
    assert.equal(result.tokensIn, 120);
    assert.equal(result.tokensOut, 30);
    assert.equal(result.cacheReadTokens, 60);
    assert.equal(result.extra?.reasoning_output_tokens, 10, "reasoning is a subset of output, not another charge");
    assert.equal(result.usageComplete, false);
    assert.equal(result.costUsdAvailable, false);
    assert.match(result.completionErrors?.[0] ?? "", /timed out/);
    assert.equal(result.models?.[0]?.tokensIn, 120);
    const runHome = (await readFile(join(workspace, "env.txt"), "utf8")).split("\n")[0]!;
    await assert.rejects(() => access(runHome), /ENOENT/);
    const sidecar = await readFile(join(logDir, "codex-usage.json"), "utf8");
    assert.equal(JSON.parse(sidecar).usageComplete, false);
    assert.equal(JSON.parse(sidecar).responses.length, 2);
    assert.doesNotMatch(sidecar, /private|secret|prompt|tool_input|instructions|auth|access_token/);
  });
});

test("CodexAdapter counts native main usage once alongside stdout and adds only genuine children", async () => {
  await adapterNativeFixture(async ({ workspace, logDir, bin, adapter }) => {
    await writeFile(bin, fakeCodexBinScript({ failOnLogin: true,
      events: [{ type: "thread.started", thread_id: "main" },
        { type: "turn.completed", usage: { input_tokens: 180, cached_input_tokens: 60, output_tokens: 30 } }],
      rollouts: {
        main: jsonl(nativeMeta(), nativeContext("turn-main"), nativeResponse("main", "turn-main", "response-one"),
          nativeResponse("main", "turn-main", "response-two", 80, 20, 10)),
        child: jsonl(nativeMeta("child", "main"), nativeMeta(), nativeContext("turn-main"),
          nativeResponse("main", "turn-main", "response-one"), nativeContext("turn-child", "gpt-6-luna"),
          nativeResponse("child", "turn-child", "response-child", 50, 40, 6), nativeTask("turn-child")),
      },
    }));
    const result = await adapter.run(adapterRunInput(workspace, logDir));
    assert.equal(result.exitReason, "success");
    assert.equal(result.tokensIn, 130);
    assert.equal(result.tokensOut, 36);
    assert.equal(result.cacheReadTokens, 100);
    assert.equal(result.usageComplete, undefined);
    assert.deepEqual(result.models?.map((usage) => [usage.modelId, usage.tokensIn, usage.tokensOut]), [
      ["gpt-6-astra", 120, 30], ["gpt-6-luna", 10, 6],
    ]);
  });
});

test("CodexAdapter sidecar failure and malformed rollout retain counters, mark partial and still clean credentials", async () => {
  await adapterNativeFixture(async ({ workspace, logDir, bin, adapter }) => {
    await mkdir(join(logDir, "codex-usage.json"));
    await writeFile(bin, fakeCodexBinScript({ failOnLogin: true,
      rollouts: { main: jsonl(nativeMeta(), nativeContext("turn-main"), nativeResponse("main", "turn-main", "response-one"))
        + '{"truncated":' },
    }));
    const result = await adapter.run(adapterRunInput(workspace, logDir));
    assert.equal(result.tokensIn, 60);
    assert.equal(result.tokensOut, 20);
    assert.equal(result.usageComplete, false);
    const runHome = (await readFile(join(workspace, "env.txt"), "utf8")).split("\n")[0]!;
    await assert.rejects(() => access(runHome), /ENOENT/);
    assert.match(await readFile(join(logDir, "codex.stderr.log"), "utf8"), /sidecar persistence failed/);
  });
});

test("CodexAdapter retains valid stdout main totals when native responses are missing, without adding the two main sources", async () => {
  await adapterNativeFixture(async ({ workspace, logDir, bin, adapter }) => {
    await writeFile(bin, fakeCodexBinScript({ failOnLogin: true,
      events: [{ type: "thread.started", thread_id: "main" },
        { type: "turn.completed", usage: { input_tokens: 180, cached_input_tokens: 60, output_tokens: 30 } }],
      rollouts: {
        main: jsonl(nativeMeta(), nativeContext("turn-main"), nativeResponse("main", "turn-main", "response-one")),
        child: jsonl(nativeMeta("child", "main"), nativeContext("turn-child", "gpt-6-luna"),
          nativeResponse("child", "turn-child", "response-child", 50, 40, 6), nativeTask("turn-child")),
      },
    }));
    const result = await adapter.run(adapterRunInput(workspace, logDir));
    assert.equal(result.exitReason, "success");
    assert.equal(result.tokensIn, 130);
    assert.equal(result.tokensOut, 36);
    assert.equal(result.cacheReadTokens, 100);
    assert.equal(result.usageComplete, false, "a disagreement cannot claim complete native capture");
    assert.deepEqual(result.models?.map((usage) => [usage.modelId, usage.tokensIn, usage.tokensOut]), [
      ["gpt-6-astra", 120, 30], ["gpt-6-luna", 10, 6],
    ]);
  });
});

test("CodexAdapter includes native compaction responses when their spend exceeds the terminal cumulative counter", async () => {
  await adapterNativeFixture(async ({ workspace, logDir, bin, adapter }) => {
    await writeFile(bin, fakeCodexBinScript({ failOnLogin: true,
      events: [{ type: "thread.started", thread_id: "main" },
        { type: "turn.completed", usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 20 } }],
      rollouts: { main: jsonl(nativeMeta(), nativeContext("turn-main"),
        nativeResponse("main", "turn-main", "response-one"), nativeResponse("main", "turn-main", "response-compaction", 80, 20, 10)) },
    }));
    const result = await adapter.run(adapterRunInput(workspace, logDir));
    assert.equal(result.tokensIn, 120);
    assert.equal(result.tokensOut, 30);
    assert.equal(result.cacheReadTokens, 60);
    assert.equal(result.usageComplete, false);
  });
});

test("CodexAdapter marks successful main completion partial when child own turns are still in flight", async () => {
  await adapterNativeFixture(async ({ workspace, logDir, bin, adapter }) => {
    await writeFile(bin, fakeCodexBinScript({ failOnLogin: true,
      events: [{ type: "thread.started", thread_id: "main" },
        { type: "turn.completed", usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 20 } }],
      rollouts: {
        main: jsonl(nativeMeta(), nativeContext("turn-main"), nativeResponse("main", "turn-main", "response-one"), nativeTask("turn-main")),
        child: jsonl(nativeMeta("child", "main"), nativeMeta(), nativeContext("turn-main"), nativeTask("turn-main", "task_started"),
          nativeTask("turn-main"), nativeContext("turn-child", "gpt-6-luna"), nativeTask("turn-child", "task_started"),
          nativeResponse("child", "turn-child", "response-child", 50, 40, 6)),
      },
    }));
    const result = await adapter.run(adapterRunInput(workspace, logDir));
    assert.equal(result.exitReason, "success");
    assert.equal(result.tokensIn, 70);
    assert.equal(result.tokensOut, 26);
    assert.equal(result.usageComplete, false);
    const sidecar = JSON.parse(await readFile(join(logDir, "codex-usage.json"), "utf8"));
    assert.ok(sidecar.issues.includes("unfinished_child_turn"), "inherited parent completion does not finish a child turn");
  });
});
