import { test } from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  accumulateOpencodeUsage,
  buildOpencodeProvenance,
  detectedProviderAuth,
  extractOpencodeText,
  hasOpencodeAuth,
  hasOpencodeError,
  hasOpencodeWork,
  opencodeSetupPlan,
  opencodeSettings,
  parseOpencodeEvents,
  planOpencodePlugins,
} from "../adapters/opencode-config.js";
import { OpencodeAdapter } from "../adapters/opencode.js";
import { SecretRegistry } from "../adapters/secrets.js";
import { getAdapter, listAdapters } from "../adapters/registry.js";
import { loadBuiltInHarnessSync } from "../adapters/user-harness.js";
import { defaultAllowFor } from "../runner/network-allowlist.js";

test("OpenCode supports OpenRouter DeepSeek V4.1 Flash with maximum reasoning effort", () => {
  const model = "openrouter/deepseek/deepseek-v4.1-flash";
  const profile = loadBuiltInHarnessSync("opencode");
  assert.ok(profile);
  const spec = { config: profile.manifest.config };
  assert.deepEqual(opencodeSettings(spec, model, [], "opencode"), { effort: "max" });
  const adapter = getAdapter("opencode", { model, env: {} }) as OpencodeAdapter;
  assert.deepEqual(adapter.settings, { effort: "max" });
  assert.equal(hasOpencodeAuth({}, spec), false, "a configured model is not a credential");
  assert.equal(hasOpencodeAuth({ OPENROUTER_API_KEY: "fake-openrouter-key" }, spec), true);
  assert.ok(defaultAllowFor("opencode", { OPENROUTER_API_KEY: "fake-openrouter-key" }).includes("openrouter.ai"));
  assert.throws(
    () => getAdapter("opencode", { model: "deepseek/deepseek-v4.1-flash", env: {} }),
    /Missing or invalid effort setting/,
    "OpenRouter model identifiers must retain their provider prefix",
  );
});

test("OpenCode effort comes from explicit options and configured variants, never variant names", () => {
  const model = "openrouter/moonshotai/kimi-k3";
  const spec = { config: { provider: { openrouter: { models: {
    "moonshotai/kimi-k3": { options: { reasoning: { effort: "high" } },
      variants: { thoughtful: { reasoning: { effort: "low" } } } },
  } } }, agent: { build: { reasoning: { effort: "medium" } } } } };
  assert.deepEqual(opencodeSettings(spec, model, [], "opencode"), { effort: "medium" });
  assert.deepEqual(opencodeSettings(spec, model, ["--variant", "thoughtful"], "opencode"), { effort: "low" });
  assert.throws(() => opencodeSettings(spec, model, ["--variant", "high"], "opencode"), /configure the selected variant explicitly/);
  assert.throws(() => opencodeSettings({}, model, [], "opencode"), /Missing or invalid effort setting/);
  assert.throws(() => opencodeSettings({ config: { provider: { openrouter: { options: { reasoning: { effort: "high" } } } } } }, model, [], "opencode"), /Missing or invalid effort setting/);
  const configuredAgent = { config: { ...spec.config, agent: { build: {
    model, variant: "thoughtful", options: { reasoning: { effort: "medium" } },
  } } } };
  assert.deepEqual(opencodeSettings(configuredAgent, undefined, [], "opencode"), { effort: "low" });
  assert.deepEqual(opencodeSettings({ config: { ...spec.config, agent: { build: {
    options: { reasoning: { effort: "medium" } }, reasoning: { effort: "high" },
  } } } }, model, [], "opencode"), { effort: "high" });
  assert.throws(() => opencodeSettings(spec, model, ["--agent", "missing"], "opencode"), /configure a primary agent explicitly/);
  assert.throws(() => opencodeSettings(spec, model, ["--attach", "http://local.invalid"], "opencode"), /use the managed model and agent configuration/);
  assert.throws(() => opencodeSettings(spec, model, ["-mother/model"], "opencode"), /use the managed model and agent configuration/);
  assert.throws(() => opencodeSettings({ config: { provider: { openrouter: { models: {
    "moonshotai/kimi-k3": { options: { reasoning: { effort: "high" }, reasoningEffort: "low" } },
  } } } } }, model, [], "opencode"), /conflicting reasoning options/);
});

test("hasOpencodeWork: false for empty, true when any surface is set", () => {
  assert.equal(hasOpencodeWork(undefined), false);
  assert.equal(hasOpencodeWork({}), false);
  assert.equal(hasOpencodeWork({ config: {} }), false);
  assert.equal(hasOpencodeWork({ skills: [], plugins: [] }), false);
  assert.equal(hasOpencodeWork({ config: { model: "openai/gpt-5" } }), true);
  assert.equal(hasOpencodeWork({ skills: [{ source: "/s" }] }), true);
  assert.equal(hasOpencodeWork({ plugins: ["@scope/p"] }), true);
  assert.equal(hasOpencodeWork({ agent: "build" }), true);
});

test("opencodeSetupPlan: ALWAYS prepares the isolated home, even for a bare run", () => {
  // Regression: a bare opencode run must still build an isolated
  // config/data home (never fall back to the host ~/.config/opencode + stored auth).
  assert.deepEqual(opencodeSetupPlan(undefined), { prepareHome: true, installExtensions: false });
  assert.deepEqual(opencodeSetupPlan({}), { prepareHome: true, installExtensions: false });
  assert.equal(opencodeSetupPlan({ agent: "build" }).installExtensions, true);
  assert.equal(opencodeSetupPlan({ config: { model: "openai/gpt-5" } }).installExtensions, true);
});

test("planOpencodePlugins: one `plugin <module>` install per module", () => {
  const plan = planOpencodePlugins({ plugins: ["@acme/oc-plugin", "another"] });
  assert.deepEqual(
    plan.map((c) => c.args),
    [["plugin", "@acme/oc-plugin"], ["plugin", "another"]],
  );
  assert.deepEqual(plan.map((c) => c.label), ["plugin install 1", "plugin install 2"]);
  assert.deepEqual(planOpencodePlugins({}), []);
});

test("auth: detected from provider env keys OR a config-defined provider", () => {
  assert.deepEqual(detectedProviderAuth({}), []);
  assert.deepEqual(detectedProviderAuth({ OPENAI_API_KEY: "x", FOO: "y" }), ["OPENAI_API_KEY"]);
  assert.equal(hasOpencodeAuth({}, {}), false);
  assert.equal(hasOpencodeAuth({ ANTHROPIC_API_KEY: "x" }, {}), true);
  // a provider that carries its own credential or endpoint is allowed with no known env key
  assert.equal(hasOpencodeAuth({}, { config: { provider: { myco: { options: { apiKey: "k" } } } } }), true);
  assert.equal(hasOpencodeAuth({}, { config: { provider: { local: { options: { baseURL: "http://h/v1" } } } } }), true);
  const envRef = { config: { provider: { myco: { options: { apiKey: "{env:MYCO_KEY}" } } } } };
  assert.equal(hasOpencodeAuth({}, envRef), false);
  // Set on the host but never forwarded into the container: not auth.
  assert.equal(hasOpencodeAuth({ MYCO_KEY: "x" }, envRef), false);
  assert.equal(hasOpencodeAuth({ MYCO_KEY: "x" }, envRef, ["MYCO_KEY"]), true);
  // a provider entry that only lists models (the built-in OpenRouter profile) is not auth
  assert.equal(hasOpencodeAuth({}, { config: { provider: { myco: {} } } }), false);
  assert.equal(hasOpencodeAuth({}, { config: loadBuiltInHarnessSync("opencode")?.manifest.config }), false);
});

test("parseOpencodeEvents: tolerates a JSON array doc, JSONL, and garbage, and strips bulky tool_use state", () => {
  const arr = parseOpencodeEvents('[{"type":"text","text":"hi"},{"type":"step_finish","cost":0.01}]');
  assert.equal(arr.length, 2);
  const jsonl = parseOpencodeEvents(
    '{"type":"tool_use","part":{"id":"p1","tool":"read","state":{"status":"completed","metadata":{"preview":"data:image/png;base64,AAAA"}}}}\n\n{"type":"text","text":"a"}\n{"type":"step_finish","cost":0.02}\n',
  );
  assert.equal(jsonl.length, 3);
  assert.deepEqual(jsonl[0], { type: "tool_use", part: { id: "p1", tool: "read" } });
  assert.deepEqual(parseOpencodeEvents("not json at all"), []);
  assert.deepEqual(parseOpencodeEvents(""), []);
});

test("accumulateOpencodeUsage: sums per-step cost + tokens from the nested `part` (real shape)", () => {
  // Real opencode 1.17.7 shape: cost/tokens live under `part`.
  const events = parseOpencodeEvents(
    JSON.stringify([
      { type: "step_start" },
      {
        type: "step_finish",
        part: {
          type: "step-finish",
          tokens: { input: 8000, output: 50, reasoning: 10, cache: { read: 3000, write: 100 }, total: 8050 },
          cost: 0.0013,
        },
      },
      {
        type: "step_finish",
        part: {
          type: "step-finish",
          tokens: { input: 9000, output: 20, reasoning: 0, cache: { read: 4000, write: 0 }, total: 9020 },
          cost: 0.0007,
        },
      },
    ]),
  );
  const u = accumulateOpencodeUsage(events);
  assert.equal(u.tokensIn, 17000);
  assert.equal(u.tokensOut, 70);
  assert.equal(u.reasoningTokens, 10);
  assert.equal(u.cacheReadTokens, 7000);
  assert.equal(u.cacheCreationTokens, 100);
  assert.ok(Math.abs(u.costUsd - 0.002) < 1e-9);
  assert.equal(u.usageComplete, true);
  assert.equal(u.costUsdAvailable, true);
});

test("accumulateOpencodeUsage: tolerates a flattened top-level shape too", () => {
  const events = parseOpencodeEvents(
    '[{"type":"step_finish","cost":0.01,"tokens":{"input":100,"output":5,"cache":{"read":0,"write":0}}}]',
  );
  const u = accumulateOpencodeUsage(events);
  assert.equal(u.tokensIn, 100);
  assert.equal(u.tokensOut, 5);
  assert.ok(Math.abs(u.costUsd - 0.01) < 1e-9);
  assert.equal(u.usageComplete, true);
  assert.equal(u.costUsdAvailable, true);
  // No modelID on the step: totals only, no per-model bucket.
  assert.deepEqual(u.models, []);
});

test("accumulateOpencodeUsage: buckets steps per modelID (part-level or top-level)", () => {
  const events = parseOpencodeEvents(
    JSON.stringify([
      {
        type: "step_finish",
        part: {
          modelID: "gpt-5.5",
          tokens: { input: 100, output: 10, cache: { read: 50, write: 5 } },
          cost: 0.25,
        },
      },
      {
        type: "step_finish",
        modelID: "claude-haiku-4-5",
        tokens: { input: 30, output: 3 },
        cost: 0.125,
      },
      {
        type: "step_finish",
        part: {
          modelID: "gpt-5.5",
          tokens: { input: 200, output: 20, cache: { read: 100, write: 0 } },
          cost: 0.5,
        },
      },
    ]),
  );
  const u = accumulateOpencodeUsage(events);
  assert.equal(u.tokensIn, 330);
  assert.deepEqual(u.models, [
    {
      modelId: "gpt-5.5",
      tokensIn: 300,
      tokensOut: 30,
      cacheReadTokens: 150,
      cacheCreationTokens: 5,
      costUsd: 0.75,
    },
    {
      modelId: "claude-haiku-4-5",
      tokensIn: 30,
      tokensOut: 3,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      costUsd: 0.125,
    },
  ]);
});

test("accumulateOpencodeUsage separates valid tokens from missing raw cost", () => {
  const u = accumulateOpencodeUsage(parseOpencodeEvents(JSON.stringify([{
    type: "step_finish",
    part: {
      modelID: "gpt-5.5",
      tokens: { input: 100, output: 5 },
    },
  }])));
  assert.equal(u.tokensIn, 100);
  assert.equal(u.tokensOut, 5);
  assert.equal(u.cacheReadTokens, 0);
  assert.equal(u.usageComplete, true);
  assert.equal(u.costUsd, 0);
  assert.equal(u.costUsdAvailable, false);
  assert.equal(u.models[0]!.costUsd, undefined);
});

test("accumulateOpencodeUsage flags malformed required counters while preserving safe diagnostics", () => {
  const missing = accumulateOpencodeUsage(parseOpencodeEvents(JSON.stringify([{
    type: "step_finish",
    tokens: { input: 50 },
    cost: 0.005,
  }])));
  assert.equal(missing.tokensIn, 50);
  assert.equal(missing.tokensOut, 0);
  assert.equal(missing.usageComplete, false);

  const malformedCache = accumulateOpencodeUsage(parseOpencodeEvents(JSON.stringify([{
    type: "step_finish",
    tokens: { input: 50, output: 5, cache: { read: {}, write: -1 } },
    cost: 0.005,
  }])));
  assert.equal(malformedCache.tokensIn, 50);
  assert.equal(malformedCache.tokensOut, 5);
  assert.equal(malformedCache.cacheReadTokens, 0);
  assert.equal(malformedCache.cacheCreationTokens, 0);
  assert.equal(malformedCache.usageComplete, false);

  const nonRecordCache = accumulateOpencodeUsage(parseOpencodeEvents(JSON.stringify([{
    type: "step_finish",
    tokens: { input: 50, output: 5, cache: [] },
    cost: 0.005,
  }])));
  assert.equal(nonRecordCache.tokensIn, 50);
  assert.equal(nonRecordCache.tokensOut, 5);
  assert.equal(nonRecordCache.usageComplete, false);

  const u = accumulateOpencodeUsage(parseOpencodeEvents(JSON.stringify([{
    type: "step_finish",
    part: {
      modelID: "gpt-5.5",
      tokens: { input: 100, output: -5, reasoning: -2, cache: { read: -1, write: -1 } },
      cost: 0.01,
    },
  }])));
  assert.equal(u.tokensIn, 100);
  assert.equal(u.tokensOut, 0);
  assert.equal(u.reasoningTokens, 0);
  assert.equal(u.cacheReadTokens, 0);
  assert.equal(u.cacheCreationTokens, 0);
  assert.equal(u.usageComplete, false);
  assert.equal(u.costUsdAvailable, true);
  assert.equal(u.costUsd, 0.01);
});

test("extractOpencodeText: concatenates text events across field shapes", () => {
  const events = parseOpencodeEvents(
    JSON.stringify([
      { type: "text", text: "Hello " },
      { type: "step_finish", cost: 0.01 },
      { type: "text", part: { text: "world" } },
      { type: "text", content: "!" },
    ]),
  );
  assert.equal(extractOpencodeText(events), "Hello world!");
});

test("hasOpencodeError: detects error events / error fields", () => {
  assert.equal(hasOpencodeError(parseOpencodeEvents('[{"type":"text","text":"ok"}]')), false);
  assert.equal(hasOpencodeError(parseOpencodeEvents('[{"type":"error","message":"boom"}]')), true);
  assert.equal(hasOpencodeError(parseOpencodeEvents('[{"type":"step_finish","error":"x"}]')), true);
});

test("buildOpencodeProvenance: records config keys and a canonical digest without raw values", () => {
  const prov = buildOpencodeProvenance({
    configDir: "/tmp/oc-home",
    spec: {
      config: {
        provider: { openai: { options: { apiKey: "super-secret" } } },
        model: "openai/gpt-5",
        mcp: { web: { type: "remote" }, fs: { type: "local" } },
      },
      plugins: ["@acme/p"],
    },
    skills: [{ name: "probe", content_sha256: "d".repeat(64) }],
  });
  assert.equal(prov.schema, "metabench/harness-extensions/v2");
  assert.equal("config_dir" in prov, false);
  assert.equal("config" in prov, false);
  assert.deepEqual(prov.marketplaces, []);
  assert.deepEqual(prov.installed, [{ id: "@acme/p" }]);
  assert.deepEqual(prov.mcp_servers.sort(), ["fs", "web"]);
  assert.deepEqual(prov.skills, [{ name: "probe", content_sha256: "d".repeat(64) }]);
  assert.deepEqual(prov.config_keys, ["mcp", "model", "provider"]);
  assert.equal(prov.config_sha256, "c5daac52db2aeef3f861eb73b1b03349d199c8a946dd1a280cc24dc54400e415");
  assert.equal(JSON.stringify(prov).includes("super-secret"), false);

  const reordered = buildOpencodeProvenance({
    configDir: "/another/host/path",
    spec: {
      config: {
        mcp: { fs: { type: "local" }, web: { type: "remote" } },
        model: "openai/gpt-5",
        provider: { openai: { options: { apiKey: "super-secret" } } },
      },
    },
    skills: [],
  });
  assert.equal(reordered.config_sha256, prov.config_sha256);

  const differentSecret = buildOpencodeProvenance({
    configDir: "/tmp/elsewhere",
    spec: {
      config: {
        provider: { openai: { options: { apiKey: "different-secret" } } },
        model: "openai/gpt-5",
        mcp: { web: { type: "remote" }, fs: { type: "local" } },
      },
    },
    skills: [],
  });
  assert.equal(
    differentSecret.config_sha256,
    prov.config_sha256,
    "secret values must not become offline-verifiable provenance",
  );

  const differentModel = buildOpencodeProvenance({
    configDir: "/tmp/elsewhere",
    spec: {
      config: {
        provider: { openai: { options: { apiKey: "super-secret" } } },
        model: "openai/gpt-5-mini",
        mcp: { web: { type: "remote" }, fs: { type: "local" } },
      },
    },
    skills: [],
  });
  assert.notEqual(differentModel.config_sha256, prov.config_sha256);
});

test("registry: opencode is registered as a harness named 'opencode'", () => {
  assert.ok(listAdapters().includes("opencode"));
  assert.equal(getAdapter("opencode").name, "opencode");
});

// Fake `opencode` CLI emitting `--format json` events. Usage/cost live on
// step_finish; failure can happen before or after that usage arrives.
function fakeOpencodeBinScript(
  opts: {
    crashStream?: boolean;
    failAfterStep?: boolean;
    malformedStep?: boolean;
    missingCost?: boolean;
  } = {},
): string {
  const step = {
    type: "step_finish",
    part: {
      modelID: "openai/gpt-5.5",
      tokens: {
        input: 100,
        output: opts.malformedStep ? -10 : 10,
        reasoning: opts.malformedStep ? -2 : 2,
        cache: { read: opts.malformedStep ? -40 : 40, write: opts.malformedStep ? -5 : 5 },
      },
      ...(opts.missingCost ? {} : { cost: 0.01 }),
    },
  };
  return [
    "#!/bin/sh",
    "printf '%s\\n' '{\"type\":\"text\",\"text\":\"{\\\"success\\\":true,\\\"outputs\\\":[\\\"answer.txt\\\"]}\"}'",
    ...(opts.crashStream
      ? ["exit 1"]
      : [
          `printf '%s\\n' '${JSON.stringify(step)}'`,
        ]),
    ...(opts.failAfterStep ? ["exit 1"] : []),
    "",
  ].join("\n");
}

async function runFakeOpencode(
  opts: {
    crashStream?: boolean;
    failAfterStep?: boolean;
    malformedStep?: boolean;
    missingCost?: boolean;
  } = {},
) {
  const root = await mkdtemp(join(tmpdir(), "metabench-opencode-usage-"));
  const workspace = join(root, "workspace");
  const logDir = join(root, "logs");
  const bin = join(root, "fake-opencode");
  const priorKey = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = "fake-openai-api-key";
  await mkdir(workspace);
  await mkdir(logDir);
  await writeFile(bin, fakeOpencodeBinScript(opts), "utf8");
  await chmod(bin, 0o755);

  const adapter = new OpencodeAdapter({
    binPath: bin,
    model: "openai/gpt-5.5",
    spec: {
      config: {
        provider: {
          openai: { models: { "gpt-5.5": { options: { reasoningEffort: "high" } } } },
        },
      },
    },
  });
  try {
    await adapter.describe();
    return await adapter.run({
      prompt: "solve the task",
      workspaceDir: workspace,
      manifest: {} as never,
      instruction: {} as never,
      env: { runId: "test", logDir },
      secrets: new SecretRegistry(),
    });
  } finally {
    await adapter.dispose();
    if (priorKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = priorKey;
    await rm(root, { recursive: true, force: true });
  }
}

test("OpencodeAdapter launches v2 headless without --dir", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-opencode-argv-"));
  const workspace = join(root, "workspace");
  const logDir = join(root, "logs");
  const bin = join(root, "fake-opencode");
  const argsFile = join(root, "args");
  const priorKey = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = "fake-openai-api-key";
  await mkdir(workspace);
  await mkdir(logDir);
  const step = {
    type: "step_finish",
    part: {
      modelID: "openai/gpt-5.5",
      tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
      cost: 0.01,
    },
  };
  await writeFile(
    bin,
    [
      "#!/bin/sh",
      `printf '%s\\n' "$@" > ${JSON.stringify(argsFile)}`,
      `printf '%s' "$NO_PROXY" > ${JSON.stringify(join(root, "no-proxy"))}`,
      "printf '%s\\n' '{\"type\":\"text\",\"text\":\"{\\\"success\\\":true,\\\"outputs\\\":[\\\"answer.txt\\\"]}\"}'",
      `printf '%s\\n' '${JSON.stringify(step)}'`,
      "",
    ].join("\n"),
    "utf8",
  );
  await chmod(bin, 0o755);
  const adapter = new OpencodeAdapter({
    binPath: bin,
    model: "openai/gpt-5.5",
    spec: {
      config: {
        provider: {
          openai: { models: { "gpt-5.5": { options: { reasoningEffort: "high" } } } },
        },
      },
    },
  });
  try {
    await adapter.describe();
    await adapter.run({
      prompt: "solve the task",
      workspaceDir: workspace,
      manifest: {} as never,
      instruction: {} as never,
      env: { runId: "test", logDir },
      secrets: new SecretRegistry(),
    });
    const args = (await readFile(argsFile, "utf8")).trim().split("\n");
    assert.deepEqual(args.slice(0, 5), ["run", "--standalone", "--auto", "--format", "json"]);
    assert.equal(args[5], "-m");
    assert.equal(args[6], "openai/gpt-5.5");
    assert.equal(args.includes("--dir"), false);
    assert.equal(args.at(-2), "--");
    assert.equal(args.at(-1), "solve the task");
    assert.equal(
      await readFile(join(root, "no-proxy"), "utf8"),
      "localhost,127.0.0.1,::1,0.0.0.0",
    );
  } finally {
    await adapter.dispose();
    if (priorKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = priorKey;
    await rm(root, { recursive: true, force: true });
  }
});

test("OpencodeAdapter reports usage + cost when a step_finish event arrives", async () => {
  const result = await runFakeOpencode();
  assert.equal(result.exitReason, "success");
  assert.equal(result.tokensIn, 100);
  assert.equal(result.tokensOut, 10);
  assert.equal(result.cacheReadTokens, 40);
  assert.equal(result.cacheCreationTokens, 5);
  assert.equal(result.costUsd, 0.01);
  assert.equal(result.costUsdAvailable, undefined, "an observed step_finish keeps cost available");
  assert.equal(result.usageComplete, undefined);
  assert.deepEqual(result.models, [
    {
      modelId: "openai/gpt-5.5",
      tokensIn: 100,
      tokensOut: 10,
      cacheReadTokens: 40,
      cacheCreationTokens: 5,
      costUsd: 0.01,
    },
  ]);
});

test("OpencodeAdapter flags zero totals as unavailable when no step_finish arrives", async () => {
  const result = await runFakeOpencode({ crashStream: true });
  assert.equal(result.exitReason, "agent_error");
  assert.equal(result.tokensIn, 0);
  assert.equal(result.tokensOut, 0);
  assert.equal(result.costUsd, 0);
  assert.equal(result.costUsdAvailable, false);
  assert.equal(result.usageComplete, false);
  assert.equal(result.models, undefined);
});

test("OpencodeAdapter preserves partial usage but marks cost unavailable after CLI failure", async () => {
  const result = await runFakeOpencode({ failAfterStep: true });
  assert.equal(result.exitReason, "agent_error");
  assert.equal(result.tokensIn, 100);
  assert.equal(result.tokensOut, 10);
  assert.equal(result.costUsd, 0.01);
  assert.equal(result.costUsdAvailable, false);
  assert.equal(result.usageComplete, false);
});

test("OpencodeAdapter keeps token and raw-cost completeness independent", async () => {
  const missingCost = await runFakeOpencode({ missingCost: true });
  assert.equal(missingCost.exitReason, "success");
  assert.equal(missingCost.tokensIn, 100);
  assert.equal(missingCost.tokensOut, 10);
  assert.equal(missingCost.usageComplete, undefined);
  assert.equal(missingCost.costUsd, 0);
  assert.equal(missingCost.costUsdAvailable, false);
  assert.equal(missingCost.models?.[0]?.costUsd, undefined);

  const malformedUsage = await runFakeOpencode({ malformedStep: true });
  assert.equal(malformedUsage.exitReason, "success");
  assert.equal(malformedUsage.tokensIn, 100);
  assert.equal(malformedUsage.tokensOut, 0);
  assert.equal(malformedUsage.cacheReadTokens, 0);
  assert.equal(malformedUsage.cacheCreationTokens, 0);
  assert.equal(malformedUsage.usageComplete, false);
  assert.equal(malformedUsage.costUsd, 0.01);
  assert.equal(malformedUsage.costUsdAvailable, undefined);
});
