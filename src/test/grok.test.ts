import assert from "node:assert/strict";
import { test } from "node:test";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  aggregateGrokStream,
  buildGrokArgs,
  DEFAULT_GROK_MAX_TURNS,
  extractGrokStreamText,
  GrokAdapter,
  GrokStreamAggregator,
  grokRunEnvironment,
  hasGrokExplicitAuth,
  parseGrokJsonLines,
  parseGrokModelUsage,
} from "../adapters/grok.js";
import { SecretRegistry } from "../adapters/secrets.js";

test("Grok run environment disables autoupdate and color for headless JSON", () => {
  assert.deepEqual(grokRunEnvironment(), {
    FORCE_COLOR: "0",
    NO_COLOR: "1",
    CI: "1",
    GROK_DISABLE_AUTOUPDATER: "1",
  });
});

test("hasGrokExplicitAuth recognizes XAI_API_KEY and legacy alias", () => {
  assert.equal(hasGrokExplicitAuth({}), false);
  assert.equal(hasGrokExplicitAuth({ XAI_API_KEY: "xai-secret" }), true);
  assert.equal(hasGrokExplicitAuth({ GROK_CODE_XAI_API_KEY: "xai-secret" }), true);
  assert.equal(hasGrokExplicitAuth({ XAI_API_KEY: "   " }), false);
});

test("parseGrokModelUsage: parses the end event's per-model map", () => {
  const models = parseGrokModelUsage({
    "grok-4.5": {
      inputTokens: 7210,
      outputTokens: 1893,
      cacheReadInputTokens: 41000,
      costUSD: 0.01268905,
    },
    "subagent-model": {
      input_tokens: 10,
      output_tokens: 4,
      cache_read_input_tokens: 2,
    },
  });
  assert.deepEqual(models, [
    {
      modelId: "grok-4.5",
      tokensIn: 7210,
      tokensOut: 1893,
      cacheReadTokens: 41000,
      cacheCreationTokens: 0,
      costUsd: 0.01268905,
    },
    {
      modelId: "subagent-model",
      tokensIn: 10,
      tokensOut: 4,
      cacheReadTokens: 2,
      cacheCreationTokens: 0,
    },
  ]);
});

test("parseGrokModelUsage: returns [] for absent/garbage input", () => {
  assert.deepEqual(parseGrokModelUsage(undefined), []);
  assert.deepEqual(parseGrokModelUsage(null), []);
  assert.deepEqual(parseGrokModelUsage("x"), []);
  assert.deepEqual(parseGrokModelUsage({ m: 42 }), []);
  assert.deepEqual(
    parseGrokModelUsage({
      m: {
        inputTokens: -1,
        outputTokens: Number.POSITIVE_INFINITY,
        cacheReadInputTokens: -2,
        costUSD: -0.1,
      },
    }),
    [{ modelId: "m", tokensIn: 0, tokensOut: 0, cacheReadTokens: 0, cacheCreationTokens: 0 }],
  );
});

test("Grok stream parser concatenates text chunks and reads end spend", () => {
  const stream = [
    '{"type":"text","data":"hello "}',
    '{"type":"thought","data":"thinking"}',
    '{"type":"text","data":"world"}',
    JSON.stringify({
      type: "end",
      stopReason: "EndTurn",
      usage: {
        input_tokens: 100,
        output_tokens: 20,
        cache_read_input_tokens: 50,
      },
      modelUsage: {
        "grok-4.5": {
          inputTokens: 100,
          outputTokens: 20,
          cacheReadInputTokens: 50,
          costUSD: 0.01,
        },
      },
      total_cost_usd: 0.01,
    }),
  ].join("\n");

  assert.equal(parseGrokJsonLines(stream).length, 4);
  assert.equal(extractGrokStreamText(parseGrokJsonLines(stream)), "hello world");

  const usage = aggregateGrokStream(stream, "grok-4.5");
  assert.equal(usage.finalMessage, "hello world");
  assert.equal(usage.tokensIn, 100);
  assert.equal(usage.tokensOut, 20);
  assert.equal(usage.cacheReadTokens, 50);
  assert.equal(usage.costUsd, 0.01);
  assert.equal(usage.costUsdAvailable, true);
  assert.equal(usage.usageComplete, true);
  assert.equal(usage.isError, false);
  assert.equal(usage.models.length, 1);
  assert.equal(usage.models[0]!.modelId, "grok-4.5");
});

test("Grok stream marks incomplete cost as unavailable", () => {
  const stream = JSON.stringify({
    type: "end",
    usage: { input_tokens: 1, output_tokens: 1 },
    total_cost_usd: 0.5,
    cost_is_partial: true,
  });
  const usage = aggregateGrokStream(stream);
  assert.equal(usage.costUsdAvailable, false);
  assert.equal(usage.costUsd, 0);
  assert.equal(usage.tokensIn, 1);
  assert.equal(usage.usageComplete, true, "partial dollars do not invalidate complete token usage");
});

test("Grok stream keeps authoritative raw cost independent of incomplete usage", () => {
  const usage = aggregateGrokStream(JSON.stringify({
    type: "end",
    usage: { input_tokens: 1, output_tokens: 1 },
    total_cost_usd: 0.5,
    usage_is_incomplete: true,
  }));
  assert.equal(usage.usageComplete, false);
  assert.equal(usage.costUsdAvailable, true);
  assert.equal(usage.costUsd, 0.5);
});

test("Grok stream rejects malformed required usage without persisting negative counters", () => {
  const missing = aggregateGrokStream(JSON.stringify({
    type: "end",
    usage: { input_tokens: 7 },
  }));
  assert.equal(missing.tokensIn, 7);
  assert.equal(missing.tokensOut, 0);
  assert.equal(missing.usageComplete, false);

  const malformedCache = aggregateGrokStream(JSON.stringify({
    type: "end",
    usage: {
      input_tokens: 7,
      output_tokens: 1,
      cacheReadInputTokens: {},
      cache_creation_input_tokens: -1,
    },
  }));
  assert.equal(malformedCache.tokensIn, 7);
  assert.equal(malformedCache.tokensOut, 1);
  assert.equal(malformedCache.cacheReadTokens, 0);
  assert.equal(malformedCache.cacheCreationTokens, 0);
  assert.equal(malformedCache.usageComplete, false);

  const usage = aggregateGrokStream(JSON.stringify({
    type: "end",
    usage: {
      inputTokens: 7,
      outputTokens: -1,
      cacheReadInputTokens: -2,
      cacheCreationInputTokens: Number.POSITIVE_INFINITY,
    },
    total_cost_usd: 0.25,
  }));
  assert.equal(usage.tokensIn, 7);
  assert.equal(usage.tokensOut, 0);
  assert.equal(usage.cacheReadTokens, 0);
  assert.equal(usage.cacheCreationTokens, 0);
  assert.equal(usage.usageComplete, false);
  assert.equal(usage.costUsdAvailable, true);
  assert.equal(usage.costUsd, 0.25);
});

function fakeGrokBinScript(): string {
  return [
    "#!/bin/sh",
    "printf '%s\\n' \"$@\" > \"$PWD/argv.txt\"",
    "printf '%s\\n' \"$GROK_HOME\" \"$XAI_API_KEY\" \"$GROK_DISABLE_AUTOUPDATER\" > \"$PWD/env.txt\"",
    "if [ -f \"$GROK_HOME/auth.json\" ]; then printf 'has-auth\\n' > \"$PWD/auth-state.txt\"; else printf 'no-auth\\n' > \"$PWD/auth-state.txt\"; fi",
    "printf '%s\\n' '{\"type\":\"text\",\"data\":\"{\\\"success\\\":true,\\\"outputs\\\":[\\\"answer.txt\\\"]}\"}'",
    "printf '%s\\n' '{\"type\":\"end\",\"stopReason\":\"EndTurn\",\"usage\":{\"input_tokens\":12,\"output_tokens\":4,\"cache_read_input_tokens\":9},\"modelUsage\":{\"grok-4.5\":{\"inputTokens\":12,\"outputTokens\":4,\"cacheReadInputTokens\":9,\"costUSD\":0.002}},\"total_cost_usd\":0.002}'",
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

test("GrokAdapter falls back to XAI_API_KEY when no file-backed login exists", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-grok-adapter-"));
  const workspace = join(root, "workspace");
  const logDir = join(root, "logs");
  const emptyHome = join(root, "empty-grok-home");
  const bin = join(root, "fake-grok");
  const priorKey = process.env.XAI_API_KEY;
  process.env.XAI_API_KEY = "fake-xai-api-key";
  await mkdir(workspace);
  await mkdir(logDir);
  await mkdir(emptyHome);

  await writeFile(bin, fakeGrokBinScript(), "utf8");
  await chmod(bin, 0o755);

  // Isolate from host ~/.grok so this path exercises API-key fallback only.
  const adapter = new GrokAdapter({
    binPath: bin,
    model: "grok-4.5",
    extraArgs: ["--effort", "high"],
    homeDir: emptyHome,
  });

  try {
    assert.deepEqual(adapter.settings, { effort: "high" });
    await adapter.describe();
    const result = await adapter.run(adapterRunInput(workspace, logDir));

    const argv = (await readFile(join(workspace, "argv.txt"), "utf8")).trim().split("\n");
    assert.ok(argv.includes("-p"));
    assert.ok(argv.includes("solve the task"));
    assert.ok(argv.includes("--output-format"));
    assert.ok(argv.includes("streaming-json"));
    assert.ok(argv.includes("--always-approve"));
    assert.ok(argv.includes("-m"));
    assert.ok(argv.includes("grok-4.5"));
    assert.ok(argv.includes("--max-turns"));
    assert.equal(argv[argv.indexOf("--max-turns") + 1], String(DEFAULT_GROK_MAX_TURNS));
    assert.ok(argv.includes("--effort"));
    assert.ok(argv.includes("high"));

    const envLines = (await readFile(join(workspace, "env.txt"), "utf8")).trim().split("\n");
    assert.ok(envLines[0] && envLines[0].length > 0, "GROK_HOME set");
    assert.equal(envLines[1], "fake-xai-api-key");
    assert.equal(envLines[2], "1");
    assert.equal((await readFile(join(workspace, "auth-state.txt"), "utf8")).trim(), "no-auth");

    assert.equal(result.exitReason, "success");
    assert.equal(result.tokensIn, 12);
    assert.equal(result.tokensOut, 4);
    assert.equal(result.cacheReadTokens, 9);
    assert.equal(result.costUsd, 0.002);
    assert.equal(result.costUsdAvailable, true);
    assert.equal(result.usageComplete, undefined);
    assert.equal(result.modelId, "grok-4.5");
    assert.ok(result.finalMessage?.includes("success"));
    assert.ok(result.completion);
  } finally {
    await adapter.dispose();
    if (priorKey === undefined) delete process.env.XAI_API_KEY;
    else process.env.XAI_API_KEY = priorKey;
    await rm(root, { recursive: true, force: true });
  }
});

test("GrokAdapter prefers file-backed login over XAI_API_KEY", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-grok-file-auth-"));
  const workspace = join(root, "workspace");
  const logDir = join(root, "logs");
  const fileHome = join(root, "grok-home");
  const bin = join(root, "fake-grok");
  const priorKey = process.env.XAI_API_KEY;
  // Even with an API key present, auth.json must win and the key must not be forwarded.
  process.env.XAI_API_KEY = "must-not-be-forwarded";
  await mkdir(workspace);
  await mkdir(logDir);
  await mkdir(fileHome);
  await writeFile(
    join(fileHome, "auth.json"),
    JSON.stringify({
      auth_mode: "oidc",
      // Secret scrubber requires ≥12 non-trivial UTF-8 bytes for credential values.
      access_token: "subscription-oidc-access-token-fixture",
      refresh_token: "subscription-oidc-refresh-token-fixture",
    }) + "\n",
    "utf8",
  );
  await writeFile(bin, fakeGrokBinScript(), "utf8");
  await chmod(bin, 0o755);

  const adapter = new GrokAdapter({
    binPath: bin,
    model: "grok-4.5",
    homeDir: fileHome,
    extraArgs: ["--effort", "high"],
  });

  try {
    await adapter.describe();
    const result = await adapter.run(adapterRunInput(workspace, logDir));

    const envLines = (await readFile(join(workspace, "env.txt"), "utf8")).trim().split("\n");
    assert.ok(envLines[0] && envLines[0].length > 0, "GROK_HOME set");
    assert.equal(envLines[1], "", "XAI_API_KEY must not be forwarded when auth.json exists");
    assert.equal(envLines[2], "1");
    assert.equal((await readFile(join(workspace, "auth-state.txt"), "utf8")).trim(), "has-auth");
    assert.equal(result.exitReason, "success");
  } finally {
    await adapter.dispose();
    if (priorKey === undefined) delete process.env.XAI_API_KEY;
    else process.env.XAI_API_KEY = priorKey;
    await rm(root, { recursive: true, force: true });
  }
});


test("GrokAdapter requires explicit supported effort before initialization", async () => {
  for (const effort of ["low", "medium", "high", "xhigh", "max"]) {
    assert.deepEqual(new GrokAdapter({ extraArgs: [`--effort=${effort}`], env: {} }).settings, { effort });
  }
  for (const extraArgs of [undefined, ["--effort"], ["--effort="], ["--effort", "auto"], ["--effort", "ultra"], ["--effort", "high", "--effort", "low"], ["--effort", "high", "--config", "private-config-token"]]) {
    assert.throws(() => new GrokAdapter({ extraArgs, env: {} }), (error: Error) => {
      assert.match(error.message, /effort/i);
      assert.doesNotMatch(error.message, /private-config-token/);
      return true;
    });
  }
  const extraArgs = ["--effort", "high"];
  const adapter = new GrokAdapter({ extraArgs, env: {} });
  extraArgs[1] = "private-args-token";
  await assert.rejects(() => adapter.describe({ network: { mode: "none" } }), (error: Error) => {
    assert.match(error.message, /effort/i);
    assert.doesNotMatch(error.message, /private-args-token/);
    return true;
  });
});

test("buildGrokArgs injects default --max-turns unless extraArgs overrides it", () => {
  const defaultArgs = buildGrokArgs("solve", "grok-5-beta", ["--effort", "max"]);
  const maxTurnsIndex = defaultArgs.indexOf("--max-turns");
  assert.ok(maxTurnsIndex >= 0);
  assert.equal(defaultArgs[maxTurnsIndex + 1], String(DEFAULT_GROK_MAX_TURNS));
  assert.equal(defaultArgs.filter((a) => a === "--max-turns" || a.startsWith("--max-turns=")).length, 1);

  // Legacy 1.0.46 profile flags also receive the positive u32 --max-turns default.
  const legacyArgs = buildGrokArgs("solve", "grok-4.7", ["--effort", "xhigh"]);
  assert.equal(legacyArgs[legacyArgs.indexOf("--max-turns") + 1], String(DEFAULT_GROK_MAX_TURNS));
  assert.ok(Number.isInteger(DEFAULT_GROK_MAX_TURNS) && DEFAULT_GROK_MAX_TURNS >= 1);

  // Space-separated override must not duplicate --max-turns.
  const spaceOverride = buildGrokArgs("solve", "grok-5-beta", ["--effort", "max", "--max-turns", "250"]);
  assert.equal(spaceOverride.filter((a) => a === "--max-turns" || a.startsWith("--max-turns=")).length, 1);
  assert.equal(spaceOverride[spaceOverride.indexOf("--max-turns") + 1], "250");

  // Equals-form override must not duplicate --max-turns.
  const eqOverride = buildGrokArgs("solve", "grok-5-beta", ["--effort", "max", "--max-turns=250"]);
  assert.equal(eqOverride.filter((a) => a === "--max-turns" || a.startsWith("--max-turns=")).length, 1);
  assert.ok(eqOverride.includes("--max-turns=250"));

  // Options after `--` or with a different flag name do not suppress the default.
  const afterDoubleDash = buildGrokArgs("solve", "grok-5-beta", ["--effort", "max", "--", "--max-turns", "5"]);
  assert.equal(afterDoubleDash[afterDoubleDash.indexOf("--max-turns") + 1], String(DEFAULT_GROK_MAX_TURNS));
  const differentFlag = buildGrokArgs("solve", "grok-5-beta", ["--effort", "max", "--max-turns-extra", "5"]);
  assert.equal(differentFlag[differentFlag.indexOf("--max-turns") + 1], String(DEFAULT_GROK_MAX_TURNS));
});

test("GrokStreamAggregator parses split chunks and multi-byte UTF-8 boundaries", () => {
  const fullStream = [
    JSON.stringify({ type: "text", data: "héllo 🚀 " }),
    "non-json warning line",
    JSON.stringify({ type: "thought", data: "thinking 日本語" }),
    JSON.stringify({ type: "text", data: "world 🌍!" }),
    JSON.stringify({
      type: "end",
      stopReason: "end_turn",
      num_turns: 4,
      usage: {
        input_tokens: 1200,
        output_tokens: 345,
        cache_read_input_tokens: 9000,
        cache_creation_input_tokens: 0,
        reasoning_tokens: 123,
      },
      modelUsage: {
        "grok-5-beta": {
          inputTokens: 1200,
          outputTokens: 345,
          cacheReadInputTokens: 9000,
          cacheCreationInputTokens: 0,
          modelCalls: 4,
        },
      },
    }),
  ].join("\r\n");

  // Feed 3-byte slices to split multi-byte UTF-8 sequences, CRLF, and JSON tokens.
  const buf = Buffer.from(fullStream, "utf8");
  const aggregator = new GrokStreamAggregator("grok-5-beta");
  for (let offset = 0; offset < buf.length; offset += 3) {
    aggregator.push(buf.subarray(offset, offset + 3));
  }
  const streamed = aggregator.finish();
  const batch = aggregateGrokStream(fullStream, "grok-5-beta");
  assert.deepEqual(streamed, batch);
  assert.equal(streamed.finalMessage, "héllo 🚀 world 🌍!");
  assert.equal(streamed.tokensIn, 1200);
  assert.equal(streamed.tokensOut, 345);
  assert.equal(streamed.cacheReadTokens, 9000);
  assert.equal(streamed.reasoningTokens, 123);
  assert.equal(streamed.costUsdAvailable, false);
  assert.equal(streamed.costUsd, 0);
  assert.equal(streamed.usageComplete, true);
  assert.equal(streamed.numTurns, 4);
  assert.equal(streamed.stopReason, "end_turn");
  assert.equal(streamed.maxTurnsReached, false);
  assert.deepEqual(streamed.models, [
    {
      modelId: "grok-5-beta",
      tokensIn: 1200,
      tokensOut: 345,
      cacheReadTokens: 9000,
      cacheCreationTokens: 0,
    },
  ]);
});

test("GrokStreamAggregator streams >512 MiB of simulated image tool_call_update lines without buffering full stdout", () => {
  // Exceed V8's ~512 MiB single-string limit using repeated ~1 MiB base64 image lines.
  const imageLine = Buffer.from(
    JSON.stringify({
      type: "tool_call_update",
      status: "completed",
      content: [{ type: "content", content: { type: "image", data: "A".repeat(1024 * 1024) } }],
    }) + "\n",
    "utf8",
  );
  const aggregator = new GrokStreamAggregator("grok-5-beta");
  const repeatCount = 540; // ~540 MiB total (> V8 max string length ~512 MiB)
  let totalBytes = 0;
  for (let i = 0; i < repeatCount; i += 1) {
    // Split every huge line across two chunks to exercise incremental assembly.
    const split = 500_000;
    aggregator.push(imageLine.subarray(0, split));
    aggregator.push(imageLine.subarray(split));
    totalBytes += imageLine.length;
  }
  assert.ok(totalBytes > 536_870_888, "stream must exceed V8 max string length");
  aggregator.push(
    Buffer.from(
      JSON.stringify({ type: "text", data: '{"success":true,"outputs":["out.txt"]}' }) + "\n" +
      JSON.stringify({
        type: "end",
        stopReason: "end_turn",
        num_turns: repeatCount,
        usage: {
          input_tokens: 835953,
          output_tokens: 127368,
          cache_read_input_tokens: 86371072,
          cache_creation_input_tokens: 0,
          reasoning_tokens: 33094,
        },
        modelUsage: {
          "grok-5-beta": {
            inputTokens: 835953,
            outputTokens: 127368,
            cacheReadInputTokens: 86371072,
            cacheCreationInputTokens: 0,
            modelCalls: repeatCount,
          },
        },
      }) + "\n",
      "utf8",
    ),
  );

  const usage = aggregator.finish();
  assert.equal(usage.finalMessage, '{"success":true,"outputs":["out.txt"]}');
  assert.equal(usage.tokensIn, 835953);
  assert.equal(usage.tokensOut, 127368);
  assert.equal(usage.cacheReadTokens, 86371072);
  assert.equal(usage.reasoningTokens, 33094);
  assert.equal(usage.costUsdAvailable, false);
  assert.equal(usage.usageComplete, true);
  assert.equal(usage.numTurns, repeatCount);
  assert.equal(usage.models.length, 1);
  assert.equal(usage.models[0]!.modelId, "grok-5-beta");
});

test("GrokStreamAggregator safely skips extraordinarily long single lines and keeps parsing", () => {
  const aggregator = new GrokStreamAggregator("grok-5-beta", 256);
  aggregator.push(Buffer.from('{"type":"text","data":"before "}\n', "utf8"));
  // Oversized line split across multiple chunks.
  aggregator.push(Buffer.from('{"type":"tool_call_update","blob":"' + "X".repeat(200), "utf8"));
  aggregator.push(Buffer.from("Y".repeat(200) + '"}\n', "utf8"));
  // Oversized line within a single chunk followed immediately by a valid event.
  aggregator.push(
    Buffer.from(
      '{"type":"tool_call_update","blob":"' + "Z".repeat(300) + '"}\n' +
      '{"type":"text","data":"after"}\n' +
      '{"type":"end","stopReason":"end_turn","usage":{"input_tokens":10,"output_tokens":5}}\n',
      "utf8",
    ),
  );
  const usage = aggregator.finish();
  assert.equal(usage.finalMessage, "before after");
  assert.equal(usage.tokensIn, 10);
  assert.equal(usage.tokensOut, 5);
  assert.equal(usage.usageComplete, true);
});

test("GrokStreamAggregator parses max_turns_reached and stopReason max_turn_requests without total_cost_usd", () => {
  const stream = [
    JSON.stringify({
      type: "usage",
      usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, reasoning_tokens: 0 },
    }),
    JSON.stringify({ type: "max_turns_reached" }),
    JSON.stringify({
      type: "end",
      stopReason: "max_turn_requests",
      num_turns: 512,
      usage: {
        input_tokens: 835953,
        cache_read_input_tokens: 86371072,
        cache_creation_input_tokens: 0,
        output_tokens: 127368,
        reasoning_tokens: 33094,
        total_tokens: 87334393,
      },
      modelUsage: {
        "grok-5-beta": {
          inputTokens: 835953,
          outputTokens: 127368,
          cacheReadInputTokens: 86371072,
          cacheCreationInputTokens: 0,
          modelCalls: 512,
        },
      },
    }),
  ].join("\n");

  const usage = aggregateGrokStream(stream, "grok-5-beta");
  assert.equal(usage.maxTurnsReached, true);
  assert.equal(usage.stopReason, "max_turn_requests");
  assert.equal(usage.numTurns, 512);
  assert.equal(usage.tokensIn, 835953);
  assert.equal(usage.tokensOut, 127368);
  assert.equal(usage.cacheReadTokens, 86371072);
  assert.equal(usage.reasoningTokens, 33094);
  assert.equal(usage.costUsd, 0);
  assert.equal(usage.costUsdAvailable, false);
  assert.equal(usage.usageComplete, true);
  assert.equal(usage.finalMessage, undefined);
  assert.deepEqual(usage.models, [
    {
      modelId: "grok-5-beta",
      tokensIn: 835953,
      tokensOut: 127368,
      cacheReadTokens: 86371072,
      cacheCreationTokens: 0,
    },
  ]);
});

test("GrokAdapter surfaces max_turns_reached cleanly, streams transcript redaction, and honors extraArgs --max-turns", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-grok-maxturns-"));
  const workspace = join(root, "workspace");
  const logDir = join(root, "logs");
  const emptyHome = join(root, "empty-grok-home");
  const bin = join(root, "fake-grok-maxturns");
  const priorKey = process.env.XAI_API_KEY;
  const secretToken = "xai-split-secret-fixture-value-12345";
  process.env.XAI_API_KEY = secretToken;
  await mkdir(workspace);
  await mkdir(logDir);
  await mkdir(emptyHome);

  // Fake CLI that flushes two separate stdout writes splitting a secret across
  // chunks, then hits max_turns_reached + end (stopReason: max_turn_requests, no total_cost_usd).
  await writeFile(
    bin,
    [
      "#!/bin/sh",
      "printf '%s\\n' \"$@\" > \"$PWD/argv.txt\"",
      `exec ${JSON.stringify(process.execPath)} -e '
        process.stdout.write("{\\"type\\":\\"thought\\",\\"data\\":\\"leaked xai-split-secret-");
        setTimeout(() => {
          process.stdout.write("fixture-value-12345\\"}\\n");
          process.stdout.write("{\\"type\\":\\"max_turns_reached\\"}\\n");
          process.stdout.write("{\\"type\\":\\"end\\",\\"stopReason\\":\\"max_turn_requests\\",\\"num_turns\\":512,\\"usage\\":{\\"input_tokens\\":500,\\"output_tokens\\":80,\\"cache_read_input_tokens\\":4000,\\"cache_creation_input_tokens\\":0,\\"reasoning_tokens\\":25},\\"modelUsage\\":{\\"grok-5-beta\\":{\\"inputTokens\\":500,\\"outputTokens\\":80,\\"cacheReadInputTokens\\":4000,\\"cacheCreationInputTokens\\":0,\\"modelCalls\\":512}}}\\n");
          process.stderr.write("Error: max turns reached\\n");
          process.exit(1);
        }, 25);
      '`,
      "",
    ].join("\n"),
    "utf8",
  );
  await chmod(bin, 0o755);

  const adapter = new GrokAdapter({
    binPath: bin,
    model: "grok-5-beta",
    extraArgs: ["--effort", "max", "--max-turns=512"],
    homeDir: emptyHome,
  });

  try {
    await adapter.describe();
    const result = await adapter.run(adapterRunInput(workspace, logDir));

    const argv = (await readFile(join(workspace, "argv.txt"), "utf8")).trim().split("\n");
    assert.equal(argv.filter((a) => a === "--max-turns" || a.startsWith("--max-turns=")).length, 1);
    assert.ok(argv.includes("--max-turns=512"));

    assert.equal(result.exitReason, "agent_error");
    assert.equal(result.tokensIn, 500);
    assert.equal(result.tokensOut, 80);
    assert.equal(result.cacheReadTokens, 4000);
    assert.equal(result.costUsdAvailable, false);
    assert.equal(result.usageComplete, undefined);
    assert.equal(result.extra?.reasoning_output_tokens, 25);
    assert.equal(result.models?.[0]?.modelId, "grok-5-beta");
    assert.deepEqual(result.completionErrors, [
      "grok reached max turns limit (512 turns, stopReason=max_turn_requests)",
    ]);

    const transcript = await readFile(join(logDir, "transcript.ndjson"), "utf8");
    assert.doesNotMatch(transcript, /xai-split-secret-fixture-value-12345/);
    assert.match(transcript, /\[REDACTED\]/);
    assert.match(transcript, /"type":"max_turns_reached"/);
  } finally {
    await adapter.dispose();
    if (priorKey === undefined) delete process.env.XAI_API_KEY;
    else process.env.XAI_API_KEY = priorKey;
    await rm(root, { recursive: true, force: true });
  }
});
