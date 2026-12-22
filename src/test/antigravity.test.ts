import assert from "node:assert/strict";
import { test } from "node:test";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ANTIGRAVITY_RESUME_PROMPT,
  antigravityApiKeySettings,
  antigravityArgs,
  AntigravityAdapter,
  antigravityConnectionDrain,
  antigravityRecoveredFromRetry,
  antigravityRetryPromptError,
  antigravityRunEnvironment,
  antigravityRunErrors,
  antigravityTokenHasRefreshToken,
  parseAntigravityStream,
} from "../adapters/antigravity.js";
import { REDACTED, SecretRegistry } from "../adapters/secrets.js";

// Fixtures follow the stream-json schema of a real agy 1.3.4 headless run
// (`agy -p … --output-format stream-json`): one {"event":"<type>","<type>":{…}}
// object per line. Usage counts are the captured run's; result.usage is the sum
// of the agent_response steps, input_tokens excludes cache reads and
// output_tokens includes thinking_tokens.
const CONVERSATION = "c0ffee00-0000-4000-8000-000000000001";
const CONTRACT = JSON.stringify({ success: true, outputs: ["answer.txt"] });
const FINAL_RESPONSE = `Wrote answer.txt.\n\`\`\`json\n${CONTRACT}\n\`\`\`\n`;

function line(event: string, payload: Record<string, unknown>): string {
  return JSON.stringify({ event, ...(event === "init" ? { conversation_id: CONVERSATION } : {}), [event]: payload });
}

function step(payload: Record<string, unknown>): string {
  return line("step_update", { conversation_id: CONVERSATION, ...payload });
}

const INIT_LINE = line("init", {
  model: "gemini-4-argon",
  cwd: "/workspace",
  tools: ["run_command", "view_file", "write_to_file"],
  permission_mode: "always-proceed",
});
const FIRST_RESPONSE_DONE = step({
  step_index: 1,
  state: "DONE",
  step_type: "agent_response",
  duration_seconds: 8.25,
  usage: { input_tokens: 11764, output_tokens: 530, thinking_tokens: 451, cache_read_tokens: 0, total_tokens: 12294 },
});
const STREAM_PREFIX = [
  INIT_LINE,
  step({ step_index: 0, state: "DONE", step_type: "user_input" }),
  step({ step_index: 1, state: "ACTIVE", step_type: "agent_response", text_delta: "Writing the file." }),
  FIRST_RESPONSE_DONE,
  // A step is re-sent as it progresses; its usage must count once.
  FIRST_RESPONSE_DONE,
  step({
    step_index: 2,
    state: "ACTIVE",
    step_type: "tool",
    tool_name: "write_to_file",
    tool_info: { name: "write_to_file", parameters: { TargetFile: "/workspace/answer.txt" } },
  }),
  step({
    step_index: 2,
    state: "DONE",
    step_type: "tool",
    tool_name: "write_to_file",
    duration_seconds: 0.02,
    tool_info: { name: "write_to_file", parameters: { TargetFile: "/workspace/answer.txt" } },
  }),
  step({ step_index: 3, state: "ACTIVE", step_type: "agent_response", text_delta: "Wrote answer.txt.\n" }),
];
const STREAM_SUCCESS = [
  ...STREAM_PREFIX,
  step({ step_index: 3, state: "ACTIVE", step_type: "agent_response", text_delta: `\`\`\`json\n${CONTRACT}\n\`\`\`\n` }),
  step({
    step_index: 3,
    state: "DONE",
    step_type: "agent_response",
    duration_seconds: 2.1,
    usage: { input_tokens: 2674, output_tokens: 10, thinking_tokens: 5, cache_read_tokens: 9720, total_tokens: 2684 },
  }),
  line("result", {
    conversation_id: CONVERSATION,
    status: "SUCCESS",
    response: FINAL_RESPONSE,
    duration_seconds: 12.89,
    num_turns: 1,
    usage: { input_tokens: 14438, output_tokens: 540, thinking_tokens: 456, cache_read_tokens: 9720, total_tokens: 14978 },
  }),
];
const RESULT_TOTALS = { tokensIn: 14438, tokensOut: 540, cacheReadTokens: 9720 };
// Only the first model call finished before the run was cut short.
const STEP_TOTALS = { tokensIn: 11764, tokensOut: 530, cacheReadTokens: 0 };

const OUTPUT_LIMIT_RETRY_MESSAGE =
  "Your previous response was cut off because it exceeded the output token limit\n" +
  "Please continue from where you left off, keeping your response shorter\n" +
  "Retries remaining: 3";
const STREAM_INTERRUPTED_RETRY_MESSAGE =
  "The stream was interrupted. Please continue the task you were working on.";
const STREAM_STALE_OUTPUT_LIMIT = [
  ...STREAM_SUCCESS.slice(0, -1),
  line("result", {
    conversation_id: CONVERSATION,
    status: "ERROR",
    finished_reason: "error",
    error: OUTPUT_LIMIT_RETRY_MESSAGE,
    response: FINAL_RESPONSE,
    duration_seconds: 12.89,
    num_turns: 1,
    usage: { input_tokens: 14438, output_tokens: 540, thinking_tokens: 456, cache_read_tokens: 9720, total_tokens: 14978 },
  }),
];
const STREAM_STALE_INTERRUPTED = [
  ...STREAM_SUCCESS.slice(0, -1),
  line("result", {
    conversation_id: CONVERSATION,
    status: "ERROR",
    finished_reason: "error",
    error: STREAM_INTERRUPTED_RETRY_MESSAGE,
    response: FINAL_RESPONSE,
    duration_seconds: 12.89,
    num_turns: 1,
    usage: { input_tokens: 14438, output_tokens: 540, thinking_tokens: 456, cache_read_tokens: 9720, total_tokens: 14978 },
  }),
];
const STREAM_OUTPUT_LIMIT_CUT_SHORT = [
  ...STREAM_PREFIX,
  step({
    step_index: 3,
    state: "DONE",
    step_type: "agent_response",
    duration_seconds: 2.1,
    usage: { input_tokens: 2674, output_tokens: 10, thinking_tokens: 5, cache_read_tokens: 9720, total_tokens: 2684 },
  }),
  line("result", {
    conversation_id: CONVERSATION,
    status: "ERROR",
    finished_reason: "error",
    error: OUTPUT_LIMIT_RETRY_MESSAGE,
    response: "Wrote answer.txt.\n",
    duration_seconds: 12.89,
    num_turns: 1,
    usage: { input_tokens: 14438, output_tokens: 540, thinking_tokens: 456, cache_read_tokens: 9720, total_tokens: 14978 },
  }),
];

const QUOTA_MESSAGE = "You have exhausted your quota on this model.";
const AGY_ERROR_LINE =
  'AGY_ERROR: {"canonical_status":"RESOURCE_EXHAUSTED","http_code":429,"grpc_code":8,"retryable":false,' +
  `"error_id":"e-1234","message":"${QUOTA_MESSAGE}"}`;
const STREAM_QUOTA = [
  INIT_LINE,
  line("result", { conversation_id: CONVERSATION, status: "ERROR", error: QUOTA_MESSAGE, usage: {
    input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 0,
  } }),
];
const STREAM_AUTH = [line("result", { status: "ERROR", error: "authentication failed or timed out" })];
const AUTH_STDERR = [
  "Authentication required. Please visit the URL to log in:",
  "https://accounts.google.com/o/oauth2/auth?client_id=fixture",
  "Waiting for authentication (timeout 60s)...",
].join("\n");

const ACCESS_TOKEN = "fake-agy-access-token-value";
const REFRESH_TOKEN = "1//fake-agy-refresh-token-value";
const REFRESHED_ACCESS_TOKEN = "fake-agy-refreshed-access-token";
// Two successive refreshes during one run: the first version is overwritten
// before the run ends, so only a mid-run inspection can learn it.
const ROTATED_ACCESS_TOKEN_1 = "fake-agy-rotated-access-token-1";
const ROTATED_ID_TOKEN_1 = "fake.agy-rotated-id-token.one";
const ROTATED_ACCESS_TOKEN_2 = "fake-agy-rotated-access-token-2";
const ROTATED_ID_TOKEN_2 = "fake.agy-rotated-id-token.two";

function tokenJson(refreshToken = REFRESH_TOKEN, accessToken = ACCESS_TOKEN, idToken = "fake.agy-id-token.value"): string {
  return JSON.stringify({
    token: {
      access_token: accessToken,
      token_type: "Bearer",
      refresh_token: refreshToken,
      expiry: "2026-10-13T19:39:00.123456+02:00",
    },
    auth_method: "consumer",
    id_token: idToken,
  });
}

test("antigravityConnectionDrain matches a server shutdown and not a quota failure", () => {
  assert.equal(antigravityConnectionDrain(
    "http2: server sent GOAWAY and closed the connection; LastStreamID=153, ErrCode=NO_ERROR, debug=\"server_shutting_down\"",
  ), true);
  assert.equal(antigravityConnectionDrain("The stream was interrupted. Please continue the task you were working on."), true);
  assert.equal(antigravityConnectionDrain(QUOTA_MESSAGE), false);
  assert.equal(antigravityConnectionDrain(undefined), false);
});

test("antigravity argv runs headless stream-json with the adapter-owned flags first", () => {
  assert.deepEqual(
    antigravityArgs("-solve the task", "gemini-4-argon", "/harness-antigravity-home/agy.log", ["--effort", "high"]),
    [
      "-p",
      "-solve the task",
      "--output-format",
      "stream-json",
      "--dangerously-skip-permissions",
      "--disable-slash-commands",
      "--model",
      "gemini-4-argon",
      "--log-file",
      "/harness-antigravity-home/agy.log",
      "--effort",
      "high",
    ],
  );
  const args = antigravityArgs("p", "m", "/home/agy.log");
  assert.ok(!args.includes("--sandbox") && !args.some((arg) => arg.startsWith("--print-timeout")));
});

test("antigravity run environment relocates HOME and disables the self-updater", () => {
  assert.deepEqual(antigravityRunEnvironment("/harness-antigravity-home"), {
    HOME: "/harness-antigravity-home",
    AGY_CLI_DISABLE_AUTO_UPDATE: "true",
    FORCE_COLOR: "0",
    NO_COLOR: "1",
    CI: "1",
  });
});

test("antigravityTokenHasRefreshToken requires a parsed token with a refresh token", () => {
  assert.equal(antigravityTokenHasRefreshToken(tokenJson()), true);
  assert.equal(antigravityTokenHasRefreshToken(tokenJson("  ")), false);
  assert.equal(antigravityTokenHasRefreshToken(JSON.stringify({ token: { access_token: ACCESS_TOKEN } })), false);
  assert.equal(antigravityTokenHasRefreshToken("not json"), false);
});

test("AntigravityAdapter requires an explicit effort and rejects adapter-owned flags", () => {
  for (const effort of ["low", "medium", "high", "xhigh", "max"]) {
    assert.deepEqual(new AntigravityAdapter({ extraArgs: ["--effort", effort], env: {} }).settings, { effort });
    assert.deepEqual(new AntigravityAdapter({ extraArgs: [`--effort=${effort}`], env: {} }).settings, { effort });
  }
  for (const extraArgs of [
    undefined,
    ["--effort"],
    ["--effort="],
    ["--effort", "none"],
    ["--effort", "ultra"],
    ["--effort", "high", "--effort", "low"],
  ]) {
    assert.throws(() => new AntigravityAdapter({ extraArgs, env: {} }), /effort/i);
  }
  for (const flag of [
    ["-p", "other prompt"],
    ["--print"],
    ["--prompt=x"],
    ["--output-format", "json"],
    ["--input-format", "stream-json"],
    ["--log-file", "/tmp/agy.log"],
    ["--print-timeout", "5m"],
    ["--sandbox"],
    ["--conversation", "c0ffee"],
    ["-c"],
    ["--continue"],
    ["-i", "hi"],
    ["--prompt-interactive"],
    ["--model=gemini-4-argon-low"],
    ["-model", "gemini-4-argon-low"],
  ]) {
    assert.throws(
      () => new AntigravityAdapter({ extraArgs: ["--effort", "high", ...flag], env: {} }),
      /extraArgs must not set/,
      flag.join(" "),
    );
  }
  // No credential is needed to construct the adapter (cloud preflight).
  assert.deepEqual(
    new AntigravityAdapter({ extraArgs: ["--effort", "low", "--add-dir", "/data"], env: {} }).settings,
    { effort: "low" },
  );
});

test("antigravity stream parser reads the result total, response and init model", () => {
  const stream = parseAntigravityStream(`${STREAM_SUCCESS.join("\n")}\n{"event":"result","res`);
  assert.deepEqual(stream, {
    finalMessage: FINAL_RESPONSE,
    modelId: "gemini-4-argon",
    resultSeen: true,
    isError: false,
    status: "SUCCESS",
    conversationId: CONVERSATION,
    usage: RESULT_TOTALS,
    usageComplete: true,
  });
});

test("antigravity stream parser falls back to finished steps when no result arrived", () => {
  const stream = parseAntigravityStream(STREAM_PREFIX.join("\n"));
  assert.deepEqual(stream, {
    // Only the deltas of the last agent_response step form the final message.
    finalMessage: "Wrote answer.txt.\n",
    modelId: "gemini-4-argon",
    resultSeen: false,
    isError: false,
    conversationId: CONVERSATION,
    usage: STEP_TOTALS,
    usageComplete: false,
  });
  const failed = parseAntigravityStream(STREAM_QUOTA.join("\n"));
  assert.equal(failed.isError, true);
  assert.equal(failed.status, "ERROR");
  assert.equal(failed.error, QUOTA_MESSAGE);
});

test("antigravityRunErrors surfaces login, quota and API failures without a 'timed out' phrase", () => {
  const auth = antigravityRunErrors(AUTH_STDERR, parseAntigravityStream(STREAM_AUTH.join("\n")), 1);
  assert.deepEqual(auth, [
    "[antigravity] authentication failed: agy has no usable OAuth login and requested an interactive one",
  ]);

  const quota = antigravityRunErrors(`${AGY_ERROR_LINE}\n`, parseAntigravityStream(STREAM_QUOTA.join("\n")), 3);
  assert.deepEqual(quota, [
    `[antigravity] ${QUOTA_MESSAGE}`,
    `[antigravity] ${AGY_ERROR_LINE}`,
    `[antigravity] agy run ERROR: ${QUOTA_MESSAGE}`,
  ]);

  const success = parseAntigravityStream(STREAM_SUCCESS.join("\n"));
  assert.deepEqual(antigravityRunErrors("", success, 0), []);
  assert.deepEqual(antigravityRunErrors("", parseAntigravityStream(""), 2), ["[antigravity] agy exited with code 2"]);
  assert.deepEqual(
    antigravityRunErrors("[agy] print timeout after 4s with turn in progress; returning partial output\n", success, 0),
    ["[antigravity] [agy] print timeout after 4s with turn in progress; returning partial output"],
  );
  for (const errors of [auth, quota]) {
    assert.ok(errors.every((error) => !/timed out/i.test(error)), "only the agent deadline may read as a time limit");
  }
});

// A stand-in `agy` binary: records argv, env and the staged home, then replays
// a stream-json fixture chosen by the workspace's `mode` file.
async function writeFakeAgy(root: string): Promise<string> {
  const fixtures = join(root, "fixtures");
  await mkdir(fixtures, { recursive: true });
  const write = (name: string, lines: readonly string[]) =>
    writeFile(join(fixtures, name), `${lines.join("\n")}\n`, "utf8");
  await write("stdout-success.jsonl", STREAM_SUCCESS);
  await write("stdout-partial.jsonl", STREAM_PREFIX);
  await write("stdout-quota.jsonl", STREAM_QUOTA);
  await write("stdout-auth.jsonl", STREAM_AUTH);
  await write("stdout-stale-output-limit.jsonl", STREAM_STALE_OUTPUT_LIMIT);
  await write("stdout-stale-interrupted.jsonl", STREAM_STALE_INTERRUPTED);
  await write("stdout-output-limit-cut-short.jsonl", STREAM_OUTPUT_LIMIT_CUT_SHORT);
  await write("stdout-goaway.jsonl", [
    INIT_LINE,
    line("result", {
      conversation_id: CONVERSATION,
      status: "ERROR",
      error: "agent executor error: generating and executing: http2: server sent GOAWAY and closed the connection; LastStreamID=153, ErrCode=NO_ERROR, debug=\"server_shutting_down\"",
      usage: { input_tokens: 10, output_tokens: 4, thinking_tokens: 1, cache_read_tokens: 6, total_tokens: 14 },
    }),
  ]);
  await write("stdout-leak.jsonl", STREAM_SUCCESS.map((entry) => entry.replace(
    '"text_delta":"Wrote answer.txt.\\n"',
    `"text_delta":"refresh ${REFRESH_TOKEN} access ${ACCESS_TOKEN}"`,
  )));
  await writeFile(join(fixtures, "auth-stderr.txt"), `${AUTH_STDERR}\n`, "utf8");
  await writeFile(join(fixtures, "refreshed-token.json"), tokenJson(REFRESH_TOKEN, REFRESHED_ACCESS_TOKEN), "utf8");
  await writeFile(join(fixtures, "rotated-token-1.json"),
    tokenJson(REFRESH_TOKEN, ROTATED_ACCESS_TOKEN_1, ROTATED_ID_TOKEN_1), "utf8");
  await writeFile(join(fixtures, "rotated-token-2.json"),
    tokenJson(REFRESH_TOKEN, ROTATED_ACCESS_TOKEN_2, ROTATED_ID_TOKEN_2), "utf8");
  const splitLine = line("step_update", { step_type: "agent_response", step_index: 1, state: "ACTIVE",
    text_delta: `split boundary ${"x".repeat(600)}${ACCESS_TOKEN} after-split-credential ${"x".repeat(600)}` });
  const splitAt = splitLine.indexOf(ACCESS_TOKEN) + 12;
  const bin = join(root, "fake-agy");
  await writeFile(bin, [
    "#!/bin/sh",
    `fixtures='${fixtures}'`,
    "token=\"$HOME/.gemini/antigravity-cli/antigravity-oauth-token\"",
    "printf '%s\\n' \"$@\" > \"$PWD/argv.txt\"",
    "printf '%s\\n' \"$HOME\" \"$AGY_CLI_DISABLE_AUTO_UPDATE\" \"$FORCE_COLOR\" \"$NO_COLOR\" \"$CI\" " +
      "\"${METABENCH_ANTIGRAVITY_OAUTH_TOKEN-<unset>}\" \"${GEMINI_API_KEY-<unset>}\" > \"$PWD/env.txt\"",
    "if [ -f \"$token\" ] && [ -w \"$token\" ]; then cp \"$token\" \"$PWD/token-seen.json\"; else echo no-token > \"$PWD/token-seen.json\"; fi",
    "if [ -f \"$HOME/.gemini/antigravity-cli/settings.json\" ]; then cp \"$HOME/.gemini/antigravity-cli/settings.json\" \"$PWD/settings-seen.json\"; fi",
    "ls -A \"$HOME/.gemini/antigravity-cli\" > \"$PWD/home-files.txt\" 2>/dev/null",
    "mode=$(cat \"$PWD/mode\" 2>/dev/null || echo success)",
    "echo 'agy: using file-based token storage' >&2",
    "case \"$mode\" in",
    "  success) cat \"$fixtures/stdout-success.jsonl\" ;;",
    "  leak)",
    "    cat \"$fixtures/stdout-leak.jsonl\"",
    "    cat \"$token\" >&2",
    // agy rewrites the token file when it refreshes the access token.
    "    cp \"$fixtures/refreshed-token.json\" \"$token\"",
    `    printf '%s\\n' '${line("step_update", { step_type: "agent_response", step_index: 4, state: "ACTIVE", text_delta: `refreshed ${REFRESHED_ACCESS_TOKEN}` })}'`,
    `    echo 'refreshed ${REFRESHED_ACCESS_TOKEN}' >&2 ;;`,
    "  split-leak)",
    // The test observes each write before releasing the next one, so pipe
    // coalescing cannot turn this into a one-chunk redaction test.
    `    printf '%s' '${splitLine.slice(0, splitAt)}'`,
    '    while [ ! -f "$PWD/continue-token" ]; do sleep 0.01; done',
    `    printf '%s\\n' '${splitLine.slice(splitAt)}'`,
    '    while [ ! -f "$PWD/finish-token" ]; do sleep 0.01; done',
    '    cat "$fixtures/stdout-success.jsonl" ;;',
    "  rotate)",
    // Two refreshes in one run; the agent prints the intermediate version,
    // which the second refresh then overwrites.
    "    cp \"$fixtures/rotated-token-1.json\" \"$token\"",
    `    printf '%s\\n' '${line("step_update", { step_type: "agent_response", step_index: 4, state: "ACTIVE",
      text_delta: `rotated ${ROTATED_ACCESS_TOKEN_1} ${ROTATED_ID_TOKEN_1}` })}'`,
    "    cat \"$token\" >&2",
    '    while [ ! -f "$PWD/continue-rotate" ]; do sleep 0.01; done',
    "    cp \"$fixtures/rotated-token-2.json\" \"$token\"",
    '    cat "$fixtures/stdout-success.jsonl" ;;',
    "  killed) cat \"$fixtures/stdout-partial.jsonl\"; exit 143 ;;",
    "  goaway)",
    "    n=0",
    "    if [ -f \"$PWD/goaway-count\" ]; then n=$(cat \"$PWD/goaway-count\"); fi",
    "    n=$((n + 1))",
    "    printf '%s\\n' \"$n\" > \"$PWD/goaway-count\"",
    "    printf '%s\\n' \"$@\" >> \"$PWD/argv-log.txt\"",
    "    printf '\\n' >> \"$PWD/argv-log.txt\"",
    "    if [ \"$n\" -eq 1 ]; then cat \"$fixtures/stdout-goaway.jsonl\"; exit 1; fi",
    "    cat \"$fixtures/stdout-success.jsonl\" ;;",
    "  hang) cat \"$fixtures/stdout-partial.jsonl\"; exec sleep 30 ;;",
    `  quota) cat "$fixtures/stdout-quota.jsonl"; echo '${AGY_ERROR_LINE}' >&2; exit 3 ;;`,
    "  auth) cat \"$fixtures/auth-stderr.txt\" >&2; cat \"$fixtures/stdout-auth.jsonl\"; exit 1 ;;",
    "  stale-output-limit) cat \"$fixtures/stdout-stale-output-limit.jsonl\" ;;",
    "  stale-interrupted)",
    "    printf '%s\\n' \"$@\" >> \"$PWD/stale-interrupted-argv.txt\"",
    "    printf '\\n' >> \"$PWD/stale-interrupted-argv.txt\"",
    "    cat \"$fixtures/stdout-stale-interrupted.jsonl\"; exit 1 ;;",
    "  output-limit-cut-short) cat \"$fixtures/stdout-output-limit-cut-short.jsonl\"; exit 1 ;;",
    "esac",
    "",
  ].join("\n"), "utf8");
  await chmod(bin, 0o755);
  return bin;
}

function adapterRunInput(workspace: string, logDir: string) {
  return {
    prompt: "solve the task",
    workspaceDir: workspace,
    manifest: {} as never,
    instruction: {} as never,
    env: { runId: "test", logDir },
    secrets: new SecretRegistry(),
  };
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

// The operator's agy app data dir: the token plus state that must never be copied.
async function writeOperatorDir(root: string, token = tokenJson()): Promise<string> {
  const dir = join(root, "agy-data");
  await mkdir(join(dir, "conversations"), { recursive: true });
  await writeFile(join(dir, "antigravity-oauth-token"), token, { encoding: "utf8", mode: 0o600 });
  await writeFile(join(dir, "settings.json"), "{}\n", "utf8");
  await writeFile(join(dir, "conversations", "c0ffee.db"), "sqlite", "utf8");
  return dir;
}

test("AntigravityAdapter stages only the operator token file and reads usage from the result", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-antigravity-file-"));
  const workspace = join(root, "workspace");
  await mkdir(workspace);
  const bin = await writeFakeAgy(root);
  const operatorDir = await writeOperatorDir(root);
  const adapter = new AntigravityAdapter({
    binPath: bin,
    model: "gemini-4-argon",
    extraArgs: ["--effort", "high"],
    homeDir: operatorDir,
    env: {},
  });
  try {
    assert.deepEqual(adapter.settings, { effort: "high" });
    await adapter.describe();
    const logs = join(root, "logs");
    const result = await adapter.run(adapterRunInput(workspace, logs));

    const [home, autoUpdate, forceColor, noColor, ci] = (await readFile(join(workspace, "env.txt"), "utf8")).split("\n");
    const argv = (await readFile(join(workspace, "argv.txt"), "utf8")).trim().split("\n");
    assert.deepEqual(argv, [
      "-p",
      "solve the task",
      "--output-format",
      "stream-json",
      "--dangerously-skip-permissions",
      "--disable-slash-commands",
      "--model",
      "gemini-4-argon",
      "--log-file",
      `${home}/agy.log`,
      "--effort",
      "high",
    ]);
    assert.equal(autoUpdate, "true");
    assert.equal(forceColor, "0");
    assert.equal(noColor, "1");
    assert.equal(ci, "1");
    // A writable copy of the token, and nothing else from the operator's dir.
    assert.equal(await readFile(join(workspace, "token-seen.json"), "utf8"), tokenJson());
    assert.equal((await readFile(join(workspace, "home-files.txt"), "utf8")).trim(), "antigravity-oauth-token");
    assert.equal(await exists(home!), false, "the per-run home (and agy.log) is removed after the run");

    assert.equal(result.exitReason, "success");
    assert.equal(result.tokensIn, RESULT_TOTALS.tokensIn);
    assert.equal(result.tokensOut, RESULT_TOTALS.tokensOut);
    assert.equal(result.cacheReadTokens, RESULT_TOTALS.cacheReadTokens);
    assert.equal(result.cacheCreationTokens, 0);
    assert.equal(result.costUsd, 0);
    assert.equal(result.costUsdAvailable, false, "agy records no USD");
    assert.equal(result.usageComplete, undefined);
    assert.equal(result.modelId, "gemini-4-argon");
    assert.equal(result.finalMessage, FINAL_RESPONSE);
    assert.deepEqual(result.completion, { success: true, outputs: ["answer.txt"] });
    assert.equal(result.completionErrors, undefined);

    assert.deepEqual((await readdir(logs)).sort(), ["antigravity.stderr.log", "transcript.ndjson"]);
    assert.match(await readFile(join(logs, "transcript.ndjson"), "utf8"), /"event":"result"/);
    assert.match(await readFile(join(logs, "antigravity.stderr.log"), "utf8"), /file-based token storage/);
  } finally {
    await adapter.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

test("antigravityApiKeySettings registers Carbon, Hydrogen, Neon and Helium on the Gemini Developer API", () => {
  assert.deepEqual(antigravityApiKeySettings("gemini-4-argon", "high"), { modelProvider: "gemini" });
  assert.deepEqual(antigravityApiKeySettings("gemini-4-carbon", "high"), {
    modelProvider: "gemini",
    customModelsConfig: {
      customModels: {
        "gemini-4-carbon": {
          apiProvider: "API_PROVIDER_GOOGLE_GEMINI",
          modelName: "gemini-4-carbon",
          thinkingLevel: "high",
        },
      },
    },
  });
  assert.deepEqual(antigravityApiKeySettings("gemini-4-hydrogen", "high"), {
    modelProvider: "gemini",
    customModelsConfig: {
      customModels: {
        "gemini-4-hydrogen": {
          apiProvider: "API_PROVIDER_GOOGLE_GEMINI",
          modelName: "gemini-4-hydrogen",
          thinkingLevel: "high",
        },
      },
    },
  });
  assert.deepEqual(antigravityApiKeySettings("gemini-4-neon", "high"), {
    modelProvider: "gemini",
    customModelsConfig: {
      customModels: {
        "gemini-4-neon": {
          apiProvider: "API_PROVIDER_GOOGLE_GEMINI",
          modelName: "gemini-4-neon",
          thinkingLevel: "high",
        },
      },
    },
  });
  assert.deepEqual(antigravityApiKeySettings("gemini-4-helium", "high"), {
    modelProvider: "gemini",
    customModelsConfig: {
      customModels: {
        "gemini-4-helium": {
          apiProvider: "API_PROVIDER_GOOGLE_GEMINI",
          modelName: "gemini-4-helium",
          thinkingLevel: "high",
        },
      },
    },
  });
  assert.deepEqual(antigravityApiKeySettings("gemini-helium", "high"), {
    modelProvider: "gemini",
    customModelsConfig: {
      customModels: {
        "gemini-helium": {
          apiProvider: "API_PROVIDER_GOOGLE_GEMINI",
          modelName: "gemini-helium",
          thinkingLevel: "high",
        },
      },
    },
  });
  assert.equal(
    antigravityApiKeySettings("gemini-4-carbon-low", "low").customModelsConfig?.customModels["gemini-4-carbon-low"]?.thinkingLevel,
    "low",
  );
  assert.equal(
    antigravityApiKeySettings("gemini-4-hydrogen-medium", "medium").customModelsConfig?.customModels["gemini-4-hydrogen-medium"]?.thinkingLevel,
    "medium",
  );
  assert.equal(
    antigravityApiKeySettings("gemini-4-carbon", "xhigh").customModelsConfig?.customModels["gemini-4-carbon"]?.thinkingLevel,
    "high",
  );
});

test("AntigravityAdapter bills GEMINI_API_KEY for Carbon and does not stage a subscription token", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-antigravity-api-key-"));
  const workspace = join(root, "workspace");
  await mkdir(workspace);
  const bin = await writeFakeAgy(root);
  const operatorDir = await writeOperatorDir(root);
  const adapter = new AntigravityAdapter({
    binPath: bin,
    model: "gemini-4-carbon",
    extraArgs: ["--effort", "high"],
    authEnv: ["GEMINI_API_KEY"],
    homeDir: operatorDir,
    env: {
      GEMINI_API_KEY: "test-gemini-api-key",
      METABENCH_ANTIGRAVITY_OAUTH_TOKEN: tokenJson(),
    },
  });
  try {
    await adapter.describe();
    const logs = join(root, "logs");
    const result = await adapter.run(adapterRunInput(workspace, logs));
    assert.equal(result.exitReason, "success");
    assert.equal(await readFile(join(workspace, "token-seen.json"), "utf8"), "no-token\n");
    assert.equal((await readFile(join(workspace, "home-files.txt"), "utf8")).trim(), "settings.json");
    assert.deepEqual(JSON.parse(await readFile(join(workspace, "settings-seen.json"), "utf8")), antigravityApiKeySettings("gemini-4-carbon", "high"));
    const envLines = (await readFile(join(workspace, "env.txt"), "utf8")).split("\n");
    assert.equal(envLines[5], "", "the subscription token is not forwarded");
    assert.equal(envLines[6], "test-gemini-api-key");
    const transcript = await readFile(join(logs, "transcript.ndjson"), "utf8");
    const stderr = await readFile(join(logs, "antigravity.stderr.log"), "utf8");
    assert.ok(!transcript.includes("test-gemini-api-key"));
    assert.ok(!stderr.includes("test-gemini-api-key"));
    assert.ok(!JSON.stringify(result).includes("test-gemini-api-key"));
  } finally {
    await adapter.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

test("AntigravityAdapter prefers the env token, never forwards it, and redacts every token value", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-antigravity-env-"));
  const workspace = join(root, "workspace");
  await mkdir(workspace);
  const bin = await writeFakeAgy(root);
  // A different file login must lose to the env token.
  const operatorDir = await writeOperatorDir(root, tokenJson("1//operator-file-refresh-token"));
  const prior = process.env.METABENCH_ANTIGRAVITY_OAUTH_TOKEN;
  process.env.METABENCH_ANTIGRAVITY_OAUTH_TOKEN = tokenJson();
  const adapter = new AntigravityAdapter({ binPath: bin, homeDir: operatorDir, extraArgs: ["--effort", "medium"] });
  try {
    await writeFile(join(workspace, "mode"), "leak", "utf8");
    await adapter.describe();
    const logs = join(root, "logs");
    const result = await adapter.run(adapterRunInput(workspace, logs));

    assert.equal(await readFile(join(workspace, "token-seen.json"), "utf8"), tokenJson());
    const envLines = (await readFile(join(workspace, "env.txt"), "utf8")).split("\n");
    assert.equal(envLines[5], "", "the token env is blanked for the CLI");
    assert.equal(result.exitReason, "success");

    const transcript = await readFile(join(logs, "transcript.ndjson"), "utf8");
    const stderr = await readFile(join(logs, "antigravity.stderr.log"), "utf8");
    for (const secret of [ACCESS_TOKEN, REFRESH_TOKEN, REFRESHED_ACCESS_TOKEN, "fake.agy-id-token.value"]) {
      assert.ok(!transcript.includes(secret), `transcript leaks ${secret}`);
      assert.ok(!stderr.includes(secret), `stderr leaks ${secret}`);
      assert.ok(!JSON.stringify(result).includes(secret), `result leaks ${secret}`);
    }
    assert.ok(transcript.includes(`refresh ${REDACTED} access ${REDACTED}`));
    // The whole file is a registered secret, and so is the token agy refreshed mid-run.
    assert.ok(stderr.includes(`${REDACTED}refreshed ${REDACTED}`));
  } finally {
    await adapter.dispose();
    if (prior === undefined) delete process.env.METABENCH_ANTIGRAVITY_OAUTH_TOKEN;
    else process.env.METABENCH_ANTIGRAVITY_OAUTH_TOKEN = prior;
    await rm(root, { recursive: true, force: true });
  }
});

test("AntigravityAdapter redacts tokens across stdout writes before the CLI exits", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-antigravity-split-token-"));
  const workspace = join(root, "workspace");
  const logs = join(root, "logs");
  await mkdir(workspace);
  const adapter = new AntigravityAdapter({ binPath: await writeFakeAgy(root), extraArgs: ["--effort", "high"],
    env: { METABENCH_ANTIGRAVITY_OAUTH_TOKEN: tokenJson() } });
  const transcriptPath = join(logs, "transcript.ndjson");
  let running: Promise<Awaited<ReturnType<AntigravityAdapter["run"]>>> | undefined;
  let settled = false;
  const waitForTranscript = async (marker: string): Promise<string> => {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const text = await readFile(transcriptPath, "utf8").catch(() => "");
      if (text.includes(marker)) return text;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error(`fake CLI did not write ${marker}`);
  };
  try {
    await writeFile(join(workspace, "mode"), "split-leak", "utf8");
    await adapter.describe();
    const input = adapterRunInput(workspace, logs);
    running = adapter.run({ ...input, env: { ...input.env, agentTimeoutMs: 30_000 } });
    void running.then(() => { settled = true; }, () => { settled = true; });
    await waitForTranscript("split boundary ");
    // The first half has reached the transcript before the second write starts.
    await writeFile(join(workspace, "continue-token"), "ready");
    const live = await waitForTranscript(" after-split-credential ");
    assert.equal(settled, false, "redaction must work before final cleanup sanitization");
    assert.ok(!live.includes(ACCESS_TOKEN), "live transcript must not contain the joined credential");
    assert.ok(live.includes(`${REDACTED} after-split-credential `));
    await writeFile(join(workspace, "finish-token"), "ready");
    const result = await running;
    assert.equal(result.exitReason, "success");
    const home = (await readFile(join(workspace, "env.txt"), "utf8")).split("\n")[0]!;
    assert.equal(await exists(home), false);
  } finally {
    await writeFile(join(workspace, "continue-token"), "ready");
    await writeFile(join(workspace, "finish-token"), "ready");
    await running?.catch(() => {});
    await adapter.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

test("AntigravityAdapter redacts token versions agy overwrites before the run ends", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-antigravity-rotate-"));
  const workspace = join(root, "workspace");
  const logs = join(root, "logs");
  await mkdir(workspace);
  const adapter = new AntigravityAdapter({ binPath: await writeFakeAgy(root), extraArgs: ["--effort", "high"],
    env: { METABENCH_ANTIGRAVITY_OAUTH_TOKEN: tokenJson() }, tokenPollMs: 20 });
  const input = adapterRunInput(workspace, logs);
  let running: Promise<Awaited<ReturnType<AntigravityAdapter["run"]>>> | undefined;
  try {
    await writeFile(join(workspace, "mode"), "rotate", "utf8");
    await adapter.describe();
    running = adapter.run({ ...input, env: { ...input.env, agentTimeoutMs: 30_000 } });
    // Let the mid-run inspection see the intermediate version before agy replaces it.
    const deadline = Date.now() + 10_000;
    while (!input.secrets.values.includes(ROTATED_ACCESS_TOKEN_1) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await writeFile(join(workspace, "continue-rotate"), "ready");
    const result = await running;
    assert.equal(result.exitReason, "success");

    const transcript = await readFile(join(logs, "transcript.ndjson"), "utf8");
    const stderr = await readFile(join(logs, "antigravity.stderr.log"), "utf8");
    for (const secret of [ROTATED_ACCESS_TOKEN_1, ROTATED_ID_TOKEN_1, ROTATED_ACCESS_TOKEN_2, ROTATED_ID_TOKEN_2]) {
      // The orchestrator scrubs the workspace with this registry after the run.
      assert.ok(input.secrets.values.includes(secret), `${secret} is registered`);
      assert.ok(!transcript.includes(secret), `transcript leaks ${secret}`);
      assert.ok(!stderr.includes(secret), `stderr leaks ${secret}`);
    }
    assert.ok(transcript.includes(`rotated ${REDACTED} ${REDACTED}`));
    assert.ok(!stderr.includes(REFRESH_TOKEN));
  } finally {
    await writeFile(join(workspace, "continue-rotate"), "ready");
    await running?.catch(() => {});
    await adapter.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

test("AntigravityAdapter rejects an env token that is not a usable token file", async () => {
  for (const value of ["not-json-secret-value", JSON.stringify({ token: { access_token: "env-access-only-value" } })]) {
    const adapter = new AntigravityAdapter({
      extraArgs: ["--effort", "high"],
      env: { METABENCH_ANTIGRAVITY_OAUTH_TOKEN: value },
    });
    try {
      await assert.rejects(() => adapter.describe(), (error: Error) => {
        assert.match(error.message, /METABENCH_ANTIGRAVITY_OAUTH_TOKEN must hold .*token\.refresh_token/);
        assert.ok(!error.message.includes("secret-value") && !error.message.includes("access-only"));
        return true;
      });
    } finally {
      await adapter.dispose();
    }
  }
});

test("containerized AntigravityAdapter names both auth options when no usable login exists", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-antigravity-no-auth-"));
  // A token file without a refresh token cannot authenticate headlessly.
  try {
    const operatorDir = await writeOperatorDir(root, JSON.stringify({ token: { access_token: ACCESS_TOKEN } }));
    for (const homeDir of [join(root, "empty"), operatorDir]) {
      const adapter = new AntigravityAdapter({ homeDir, extraArgs: ["--effort", "high"], env: {} });
      try {
        await assert.rejects(
          () => adapter.run({
            ...adapterRunInput(root, join(root, "logs")),
            network: { mode: "none", containerize: true, allow: [] },
          }),
          /METABENCH_ANTIGRAVITY_OAUTH_TOKEN.*METABENCH_ANTIGRAVITY_HOME.*~\/\.gemini\/antigravity-cli/s,
        );
      } finally {
        await adapter.dispose();
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("AntigravityAdapter maps failures, kills and the agent deadline to agent_error", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-antigravity-failure-"));
  const workspace = join(root, "workspace");
  await mkdir(workspace);
  const bin = await writeFakeAgy(root);
  const adapter = new AntigravityAdapter({
    binPath: bin,
    extraArgs: ["--effort", "low"],
    homeDir: await writeOperatorDir(root),
    env: {},
  });
  const runMode = async (mode: string, agentTimeoutMs?: number) => {
    await writeFile(join(workspace, "mode"), mode, "utf8");
    const base = adapterRunInput(workspace, join(root, `logs-${mode}`));
    return adapter.run({ ...base, env: { ...base.env, ...(agentTimeoutMs ? { agentTimeoutMs } : {}) } });
  };
  try {
    const quota = await runMode("quota");
    assert.equal(quota.exitReason, "agent_error");
    assert.deepEqual(quota.completionErrors?.slice(0, 3), [
      `[antigravity] ${QUOTA_MESSAGE}`,
      `[antigravity] ${AGY_ERROR_LINE}`,
      `[antigravity] agy run ERROR: ${QUOTA_MESSAGE}`,
    ]);
    assert.equal(quota.usageComplete, undefined, "the result total closes the usage");

    const auth = await runMode("auth");
    assert.equal(auth.exitReason, "agent_error");
    assert.equal(
      auth.completionErrors?.[0],
      "[antigravity] authentication failed: agy has no usable OAuth login and requested an interactive one",
    );
    assert.ok(auth.completionErrors?.every((error) => !/timed out/i.test(error)));

    const killed = await runMode("killed");
    assert.equal(killed.exitReason, "agent_error");
    assert.equal(killed.usageComplete, false, "no result total: an in-flight call is missing");
    assert.equal(killed.tokensIn, STEP_TOTALS.tokensIn, "finished steps remain diagnostic");
    assert.equal(killed.tokensOut, STEP_TOTALS.tokensOut);
    assert.equal(killed.completionErrors?.[0], "[antigravity] agy exited with code 143");

    // Killed by the agent budget: the timeout leads the claim errors (as for
    // codex and musecode) and the usage of finished steps survives.
    const timedOut = await runMode("hang", 1_000);
    assert.equal(timedOut.exitReason, "agent_error");
    assert.equal(timedOut.completionErrors?.[0], "[antigravity] agent timed out after 1s");
    assert.equal(timedOut.usageComplete, false);
    assert.equal(timedOut.tokensIn, STEP_TOTALS.tokensIn);
    assert.match(
      await readFile(join(root, "logs-hang", "antigravity.stderr.log"), "utf8"),
      /\[antigravity\] agent timed out after 1s/,
    );

    const resumed = await runMode("goaway");
    assert.equal(resumed.exitReason, "success");
    assert.equal(resumed.tokensIn, RESULT_TOTALS.tokensIn + 10);
    assert.equal(resumed.tokensOut, RESULT_TOTALS.tokensOut + 4);
    assert.equal(resumed.cacheReadTokens, RESULT_TOTALS.cacheReadTokens + 6);
    assert.equal(resumed.usageComplete, undefined);
    const argvLog = await readFile(join(workspace, "argv-log.txt"), "utf8");
    assert.equal(argvLog.split("\n\n").filter((block) => block.trim()).length, 2);
    assert.match(argvLog, new RegExp(`--conversation\\n${CONVERSATION}`));
    assert.match(argvLog, new RegExp(ANTIGRAVITY_RESUME_PROMPT.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.match(
      await readFile(join(root, "logs-goaway", "antigravity.stderr.log"), "utf8"),
      new RegExp(`resuming conversation ${CONVERSATION} \\(1/3\\)`),
    );
    assert.equal(resumed.completionErrors, undefined);

    // agy 1.5.x stamps earlier auto-retried output-token-limit or stream-interrupted
    // prompts onto result.status="ERROR" even when the agent recovered and completed
    // with a valid contract. Grade those as finished without an extra resume turn.
    const staleOutput = await runMode("stale-output-limit");
    assert.equal(staleOutput.exitReason, "success");
    assert.deepEqual(staleOutput.completion, { success: true, outputs: ["answer.txt"] });
    assert.equal(staleOutput.completionErrors, undefined);
    assert.match(
      await readFile(join(root, "logs-stale-output-limit", "antigravity.stderr.log"), "utf8"),
      /graded as finished despite stale retry error/,
    );

    const staleInterrupted = await runMode("stale-interrupted");
    assert.equal(staleInterrupted.exitReason, "success");
    assert.deepEqual(staleInterrupted.completion, { success: true, outputs: ["answer.txt"] });
    assert.equal(staleInterrupted.completionErrors, undefined);
    const staleArgvLog = await readFile(join(workspace, "stale-interrupted-argv.txt"), "utf8");
    assert.equal(staleArgvLog.split("\n\n").filter((block) => block.trim()).length, 1);

    // Without a valid completion contract, an output-token-limit ERROR stays agent_error.
    const cutShort = await runMode("output-limit-cut-short");
    assert.equal(cutShort.exitReason, "agent_error");
    assert.equal(cutShort.completion, undefined);
    assert.equal(cutShort.completionErrors?.[0], `[antigravity] agy run ERROR: ${OUTPUT_LIMIT_RETRY_MESSAGE}`);
  } finally {
    await adapter.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

test("antigravityRecoveredFromRetry accepts only completed retry-prompt runs with no fatal errors", () => {
  assert.equal(antigravityRetryPromptError(OUTPUT_LIMIT_RETRY_MESSAGE), true);
  assert.equal(
    antigravityRetryPromptError(
      "A response attempt was discarded because its combined reasoning and output exceeded the output token limit",
    ),
    true,
  );
  assert.equal(antigravityRetryPromptError(STREAM_INTERRUPTED_RETRY_MESSAGE), true);
  assert.equal(antigravityRetryPromptError(QUOTA_MESSAGE), false);
  assert.equal(antigravityRetryPromptError("http2: server sent GOAWAY"), false);
  assert.equal(antigravityRetryPromptError(undefined), false);

  const recovered = parseAntigravityStream(STREAM_STALE_OUTPUT_LIMIT.join("\n"));
  assert.equal(recovered.recoveredError, OUTPUT_LIMIT_RETRY_MESSAGE);
  assert.equal(antigravityRecoveredFromRetry("", recovered, 0, true), true);
  assert.equal(antigravityRecoveredFromRetry("", recovered, 1, true), true);
  assert.equal(antigravityRecoveredFromRetry("", recovered, 0, false), false);
  assert.equal(antigravityRecoveredFromRetry("", recovered, null, true), false);
  assert.equal(antigravityRecoveredFromRetry(`${AGY_ERROR_LINE}\n`, recovered, 3, true), false);
  assert.equal(antigravityRecoveredFromRetry(AUTH_STDERR, recovered, 1, true), false);
  assert.equal(antigravityRecoveredFromRetry("[agy] print timeout after 4s\n", recovered, 0, true), false);

  // If the last step before result was not a completed agent_response, do not treat as recovered.
  const unfinishedStep = parseAntigravityStream([
    ...STREAM_PREFIX,
    line("result", {
      conversation_id: CONVERSATION,
      status: "ERROR",
      error: OUTPUT_LIMIT_RETRY_MESSAGE,
      response: FINAL_RESPONSE,
      usage: { input_tokens: 10, output_tokens: 4, thinking_tokens: 1, cache_read_tokens: 6, total_tokens: 14 },
    }),
  ].join("\n"));
  assert.equal(unfinishedStep.recoveredError, undefined);
  assert.equal(antigravityRecoveredFromRetry("", unfinishedStep, 0, true), false);
});
