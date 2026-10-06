import { test } from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ClaudeCodeAdapter,
  claudeRunEnvironment,
  isClaudeRefusalEvent,
  isClaudeRefusalFallbackEvent,
  parseClaudeModelUsage,
} from "../adapters/claude-code.js";
import { SecretRegistry } from "../adapters/secrets.js";

test("Claude runs disable refusal fallback to preserve the pinned primary model", () => {
  assert.deepEqual(claudeRunEnvironment(), {
    FORCE_COLOR: "0",
    NO_COLOR: "1",
    CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK: "1",
    CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: "0",
  });
  assert.equal(isClaudeRefusalFallbackEvent({ type: "system", subtype: "model_refusal_fallback" }), true);
  assert.equal(isClaudeRefusalFallbackEvent({ type: "system", subtype: "init" }), false);
});

test("parseClaudeModelUsage: parses the result event's per-model map (camelCase)", () => {
  const models = parseClaudeModelUsage({
    "claude-fable-5": {
      inputTokens: 1200,
      outputTokens: 300,
      cacheReadInputTokens: 5000,
      cacheCreationInputTokens: 700,
      costUSD: 0.42,
      contextWindow: 200000,
    },
    "claude-haiku-4-5-20251001": {
      inputTokens: 90,
      outputTokens: 10,
    },
  });
  assert.deepEqual(models, [
    {
      modelId: "claude-fable-5",
      tokensIn: 1200,
      tokensOut: 300,
      cacheReadTokens: 5000,
      cacheCreationTokens: 700,
      costUsd: 0.42,
    },
    {
      modelId: "claude-haiku-4-5-20251001",
      tokensIn: 90,
      tokensOut: 10,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
    },
  ]);
});

test("parseClaudeModelUsage: tolerates snake_case field names", () => {
  const models = parseClaudeModelUsage({
    m: { input_tokens: 5, output_tokens: 6, cache_read_input_tokens: 7, cache_creation_input_tokens: 8, cost_usd: 0.1 },
  });
  assert.deepEqual(models, [
    { modelId: "m", tokensIn: 5, tokensOut: 6, cacheReadTokens: 7, cacheCreationTokens: 8, costUsd: 0.1 },
  ]);
});

test("parseClaudeModelUsage: returns [] for absent/garbage input and skips non-record entries", () => {
  assert.deepEqual(parseClaudeModelUsage(undefined), []);
  assert.deepEqual(parseClaudeModelUsage(null), []);
  assert.deepEqual(parseClaudeModelUsage("x"), []);
  assert.deepEqual(parseClaudeModelUsage({ m: 42 }), []);
  assert.deepEqual(
    parseClaudeModelUsage({
      m: {
        inputTokens: -1,
        outputTokens: Number.POSITIVE_INFINITY,
        cacheReadInputTokens: -2,
        cacheCreationInputTokens: Number.NaN,
        costUSD: -0.1,
      },
    }),
    [{ modelId: "m", tokensIn: 0, tokensOut: 0, cacheReadTokens: 0, cacheCreationTokens: 0 }],
  );
});

// Fake `claude` CLI emitting a stream-json transcript. The full stream ends in
// the terminal result event (authoritative usage + total_cost_usd); the
// crashStream variant dies after an assistant event with no result event.
function fakeClaudeBinScript(
  opts: {
    crashStream?: boolean;
    resultWithoutUsage?: boolean;
    malformedUsage?: boolean;
    malformedCacheUsage?: boolean;
    errorResult?: boolean;
  } = {},
): string {
  const terminalResult = {
    type: "result",
    result: "{\"success\":true,\"outputs\":[\"answer.txt\"]}",
    total_cost_usd: 0.01,
    ...(opts.resultWithoutUsage
      ? {}
      : {
          usage: {
            input_tokens: 10,
            output_tokens: opts.malformedUsage ? -3 : 3,
            cache_read_input_tokens: opts.malformedCacheUsage ? -4 : 4,
            cache_creation_input_tokens: opts.malformedCacheUsage ? null : 1,
          },
        }),
    modelUsage: {
      "claude-fable-5": {
        inputTokens: 10,
        outputTokens: 3,
        cacheReadInputTokens: 4,
        cacheCreationInputTokens: 1,
        costUSD: 0.01,
      },
    },
    ...(opts.errorResult ? { is_error: true } : {}),
  };
  return [
    "#!/bin/sh",
    "printf '%s\\n' \"$@\" > \"$PWD/argv.txt\"",
    "printf '%s\\n' \"$CLAUDE_CODE_EFFORT_LEVEL\" > \"$PWD/effort.txt\"",
    "printf '%s\\n' '{\"type\":\"system\",\"subtype\":\"init\",\"model\":\"claude-fable-5\"}'",
    "printf '%s\\n' '{\"type\":\"assistant\",\"message\":{\"usage\":{\"input_tokens\":8,\"output_tokens\":2,\"cache_read_input_tokens\":4,\"cache_creation_input_tokens\":1}}}'",
    ...(opts.crashStream
      ? ["exit 1"]
      : [
          `printf '%s\\n' '${JSON.stringify(terminalResult)}'`,
        ]),
    "",
  ].join("\n");
}

async function runFakeClaude(
  opts: {
    crashStream?: boolean;
    resultWithoutUsage?: boolean;
    malformedUsage?: boolean;
    malformedCacheUsage?: boolean;
    errorResult?: boolean;
    effort?: string;
    extraArgs?: string[];
    expectedEffort?: string;
  } = {},
) {
  const root = await mkdtemp(join(tmpdir(), "metabench-claude-usage-"));
  const workspace = join(root, "workspace");
  const logDir = join(root, "logs");
  const emptyHome = join(root, "empty-claude-config");
  const bin = join(root, "fake-claude");
  const priorHome = process.env.METABENCH_CLAUDE_CONFIG_DIR;
  process.env.METABENCH_CLAUDE_CONFIG_DIR = emptyHome;
  await mkdir(workspace);
  await mkdir(logDir);
  await mkdir(emptyHome);
  await writeFile(bin, fakeClaudeBinScript(opts), "utf8");
  await chmod(bin, 0o755);

  const adapter = new ClaudeCodeAdapter({
    binPath: bin,
    model: "claude-fable-5",
    extraArgs: opts.extraArgs ?? ["--effort", "max"],
    env: {
      ...process.env,
      CLAUDE_CODE_EFFORT_LEVEL: opts.effort,
      MAX_THINKING_TOKENS: undefined,
      CLAUDE_CODE_DISABLE_ADAPTIVE_THINKING: undefined,
    },
  });
  try {
    await adapter.describe();
    const result = await adapter.run({
      prompt: "solve the task",
      workspaceDir: workspace,
      manifest: {} as never,
      instruction: {} as never,
      env: { runId: "test", logDir },
      secrets: new SecretRegistry(),
    });
    const expectedEffort = opts.expectedEffort ?? opts.effort ?? "max";
    assert.deepEqual(adapter.settings, { effort: expectedEffort });
    assert.equal((await readFile(join(workspace, "effort.txt"), "utf8")).trim(), expectedEffort);
    const argv = (await readFile(join(workspace, "argv.txt"), "utf8")).trim().split("\n");
    assert.ok(argv.join("\n").includes("--effort\nmax"));
    const expectedExtraArgs = opts.extraArgs ?? ["--effort", "max"];
    assert.deepEqual(argv.slice(-expectedExtraArgs.length), expectedExtraArgs);
    return result;
  } finally {
    await adapter.dispose();
    if (priorHome === undefined) delete process.env.METABENCH_CLAUDE_CONFIG_DIR;
    else process.env.METABENCH_CLAUDE_CONFIG_DIR = priorHome;
    await rm(root, { recursive: true, force: true });
  }
}

test("ClaudeCodeAdapter reports usage + cost from the terminal result event", async () => {
  const result = await runFakeClaude();
  assert.equal(result.exitReason, "success");
  assert.equal(result.tokensIn, 10);
  assert.equal(result.tokensOut, 3);
  assert.equal(result.cacheReadTokens, 4);
  assert.equal(result.cacheCreationTokens, 1);
  assert.equal(result.costUsd, 0.01);
  assert.equal(result.costUsdAvailable, undefined, "a complete stream keeps cost available");
  assert.equal(result.usageComplete, undefined);
  assert.equal(result.modelId, "claude-fable-5");
  assert.deepEqual(result.models, [
    {
      modelId: "claude-fable-5",
      tokensIn: 10,
      tokensOut: 3,
      cacheReadTokens: 4,
      cacheCreationTokens: 1,
      costUsd: 0.01,
    },
  ]);
});

test("ClaudeCodeAdapter keeps partial tokens but flags cost when the result event never arrives", async () => {
  const result = await runFakeClaude({ crashStream: true });
  assert.equal(result.exitReason, "agent_error");
  // Partial assistant-event usage is kept as captured…
  assert.equal(result.tokensIn, 8);
  assert.equal(result.tokensOut, 2);
  assert.equal(result.cacheReadTokens, 4);
  assert.equal(result.cacheCreationTokens, 1);
  // …but the dollar total is an unknown, not a free run.
  assert.equal(result.costUsd, 0);
  assert.equal(result.costUsdAvailable, false);
  assert.equal(result.usageComplete, false);
});

test("ClaudeCodeAdapter requires terminal usage but not agent success for complete capture", async () => {
  const missing = await runFakeClaude({ resultWithoutUsage: true });
  assert.equal(missing.usageComplete, false);
  assert.equal(missing.costUsdAvailable, undefined, "the terminal raw dollar total is still known");

  const malformed = await runFakeClaude({ malformedUsage: true });
  assert.equal(malformed.usageComplete, false);
  assert.equal(malformed.tokensIn, 10);
  assert.equal(malformed.tokensOut, 2, "invalid terminal output does not replace captured diagnostics");
  assert.equal(malformed.cacheReadTokens, 4);
  assert.equal(malformed.cacheCreationTokens, 1);
  assert.equal(malformed.costUsdAvailable, undefined, "raw dollars remain independently authoritative");

  const malformedCache = await runFakeClaude({ malformedCacheUsage: true });
  assert.equal(malformedCache.usageComplete, false);
  assert.equal(malformedCache.tokensIn, 10);
  assert.equal(malformedCache.tokensOut, 3);
  assert.equal(malformedCache.cacheReadTokens, 4, "invalid terminal cache does not replace safe diagnostics");
  assert.equal(malformedCache.cacheCreationTokens, 1);
  assert.equal(malformedCache.costUsdAvailable, undefined);

  const failed = await runFakeClaude({ errorResult: true });
  assert.equal(failed.exitReason, "agent_error");
  assert.equal(failed.usageComplete, undefined, "authoritative terminal usage survives agent failure");
});

// Runs set CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK, so the refusal that actually
// fires is `model_refusal_no_fallback`. Matching only the fallback subtype let
// every real policy block through as an ordinary coding failure.
test("both refusal subtypes are detected, including the no-fallback one runs actually hit", () => {
  assert.equal(isClaudeRefusalEvent({ type: "system", subtype: "model_refusal_no_fallback" }), true);
  assert.equal(isClaudeRefusalEvent({ type: "system", subtype: "model_refusal_fallback" }), true);
  assert.equal(isClaudeRefusalEvent({ type: "system", subtype: "init" }), false);
  assert.equal(isClaudeRefusalEvent({ type: "assistant", subtype: "model_refusal_no_fallback" }), false);
  // The fallback-specific detector stays narrow: it drives a different message.
  assert.equal(isClaudeRefusalFallbackEvent({ type: "system", subtype: "model_refusal_no_fallback" }), false);
});


test("ClaudeCodeAdapter requires explicit native effort before initialization", async () => {
  for (const effort of ["low", "medium", "high", "xhigh", "max"]) {
    assert.deepEqual(new ClaudeCodeAdapter({ extraArgs: [`--effort=${effort}`], env: {} }).settings, { effort });
  }
  assert.deepEqual(new ClaudeCodeAdapter({ extraArgs: ["--effort", "ultracode"], env: {} }).settings, { effort: "xhigh", ultracode: true });
  assert.deepEqual(new ClaudeCodeAdapter({ extraArgs: ["--effort", "max"], env: { CLAUDE_CODE_EFFORT_LEVEL: "high" } }).settings, { effort: "high" });
  for (const extraArgs of [undefined, ["--effort"], ["--effort="], ["--effort", "auto"], ["--effort", "none"], ["--effort", "ultra"], ["--effort", "max", "--effort", "invalid"], ["--effort", "max", "--settings", "private-settings-token"]]) {
    assert.throws(() => new ClaudeCodeAdapter({ extraArgs, env: {} }), /effort/i);
  }
  assert.throws(() => new ClaudeCodeAdapter({ extraArgs: ["--effort", "private-effort-token", "--effort", "high"], env: {} }), (error: Error) => {
    assert.match(error.message, /effort/i);
    assert.doesNotMatch(error.message, /private-effort-token/);
    return true;
  });
  assert.throws(() => new ClaudeCodeAdapter({ extraArgs: ["--effort", "max"], env: { CLAUDE_CODE_EFFORT_LEVEL: "auto" } }), /effort/i);
  const sourceEnv: NodeJS.ProcessEnv = {};
  const adapter = new ClaudeCodeAdapter({ extraArgs: ["--effort", "max"], env: sourceEnv });
  sourceEnv.CLAUDE_CODE_EFFORT_LEVEL = "private-env-token";
  await assert.rejects(() => adapter.describe({ network: { mode: "none" } }), (error: Error) => {
    assert.match(error.message, /effort/i);
    assert.doesNotMatch(error.message, /private-env-token/);
    return true;
  });
});

test("ClaudeCodeAdapter launches with its validated environment effort override", async () => {
  assert.equal((await runFakeClaude({ effort: "high" })).exitReason, "success");
});


test("ClaudeCodeAdapter preserves the native last effort override after the profile effort", async () => {
  for (const [profileEffort, overrideEffort] of [["max", "high"], ["high", "max"]]) {
    const extraArgs = ["--effort", profileEffort!, "--effort", overrideEffort!];
    assert.deepEqual(new ClaudeCodeAdapter({ extraArgs, env: {} }).settings, { effort: overrideEffort });
    assert.equal((await runFakeClaude({ extraArgs, expectedEffort: overrideEffort })).exitReason, "success");
  }
  assert.deepEqual(new ClaudeCodeAdapter({ extraArgs: ["--effort", "ultracode", "--effort", "high"], env: {} }).settings, { effort: "high" });
});
