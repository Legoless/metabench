import { test } from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  accumulateOpencodeUsage,
  buildOpencodeProvenance,
  describeOpencodeError,
  detectedProviderAuth,
  extractOpencodeText,
  hasOpencodeAuth,
  hasOpencodeError,
  hasOpencodeWork,
  mergeOpencodeSessionUsage,
  opencodeErrorsAfterFinalStop,
  opencodeSetupPlan,
  opencodeSettings,
  parseOpencodeEvents,
  planOpencodePlugins,
  summarizeOpencodeSessions,
} from "../adapters/opencode-config.js";
import { OpencodeAdapter, readOpencodeSessionRows } from "../adapters/opencode.js";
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

test("hasOpencodeError: ignores OpenCode 2.4 retry events but not a later fatal error", () => {
  const retry =
    '{"type":"retry","timestamp":1796377621107,"sessionID":"ses_1","messageID":"msg_1","attempt":2,"nextRetryAt":1796377622881,' +
    '"error":{"type":"provider.internal","message":"upstream overloaded","status":503,"retryAfterMs":1000}}';
  const done = '{"type":"step_finish","sessionID":"ses_1","part":{"type":"step-finish","tokens":{"input":1,"output":1,"reasoning":0,"cache":{"read":0,"write":0}},"cost":0}}';
  assert.equal(hasOpencodeError(parseOpencodeEvents(`${retry}\n${done}`)), false);
  assert.equal(hasOpencodeError(parseOpencodeEvents(`${retry}\n{"type":"error","error":{"message":"boom"}}`)), true);
});

// Real OpenCode 2.4.4 session_v2 rows: a parent that launched one background
// subagent. The parent's `run --format json` stream carried only its own steps.
const OC24_PARENT = { parent_id: null, cost: 0.000745878, tokens_input: 576, tokens_output: 230, tokens_reasoning: 90, tokens_cache_read: 13981, tokens_cache_write: 7389 };
const OC24_CHILD = { parent_id: "ses_parent", cost: 0.000550119, tokens_input: 13, tokens_output: 199, tokens_reasoning: 14, tokens_cache_read: 5853, tokens_cache_write: 6068 };
const OC24_STREAM_STEP = {
  type: "step_finish",
  part: { tokens: { input: 19, output: 221, reasoning: 90, cache: { read: 13981, write: 7389 } }, cost: 0.000709218 },
};

test("summarizeOpencodeSessions sums parent and subagent sessions and rejects malformed rows", () => {
  const totals = summarizeOpencodeSessions([OC24_PARENT, OC24_CHILD]);
  assert.ok(totals);
  assert.equal(totals.sessions, 2);
  assert.equal(totals.childSessions, 1);
  assert.equal(totals.tokensIn, 589);
  assert.equal(totals.tokensOut, 429);
  assert.equal(totals.reasoningTokens, 104);
  assert.equal(totals.cacheReadTokens, 19834);
  assert.equal(totals.cacheCreationTokens, 13457);
  assert.ok(Math.abs(totals.costUsd - 0.001295997) < 1e-12);
  assert.ok(Math.abs(totals.childCostUsd - 0.000550119) < 1e-12);
  assert.equal(summarizeOpencodeSessions([]), undefined);
  assert.equal(summarizeOpencodeSessions(undefined), undefined);
  assert.equal(summarizeOpencodeSessions([OC24_PARENT, { ...OC24_CHILD, cost: null }]), undefined);
  assert.equal(summarizeOpencodeSessions([OC24_PARENT, { ...OC24_CHILD, tokens_output: -1 }]), undefined);
  assert.equal(summarizeOpencodeSessions([{ ...OC24_PARENT, parent_id: 7 }]), undefined);
});

test("mergeOpencodeSessionUsage prefers the session store only when it covers the stream", () => {
  const stream = accumulateOpencodeUsage([OC24_STREAM_STEP]);
  const stored = summarizeOpencodeSessions([OC24_PARENT, OC24_CHILD]);
  const merged = mergeOpencodeSessionUsage(stream, stored);
  assert.equal(merged.stored, stored);
  assert.equal(merged.usage.tokensIn, 589);
  assert.equal(merged.usage.tokensOut, 429);
  assert.equal(merged.usage.reasoningTokens, 104);
  assert.equal(merged.usage.cacheReadTokens, 19834);
  assert.equal(merged.usage.cacheCreationTokens, 13457);
  assert.ok(Math.abs(merged.usage.costUsd - 0.001295997) < 1e-12);
  assert.equal(merged.usage.usageComplete, stream.usageComplete);
  assert.equal(merged.usage.costUsdAvailable, stream.costUsdAvailable);
  assert.deepEqual(mergeOpencodeSessionUsage(stream, undefined), { usage: stream });
  // A store that lost the parent's steps never replaces what the stream saw.
  const partial = summarizeOpencodeSessions([OC24_CHILD]);
  assert.deepEqual(mergeOpencodeSessionUsage(stream, partial), { usage: stream });
  // Per-model buckets only cover streamed steps, so they go when the store adds usage.
  const withModel = accumulateOpencodeUsage([{ ...OC24_STREAM_STEP, part: { ...OC24_STREAM_STEP.part, modelID: "qwen/qwen4-35b-a3b" } }]);
  assert.equal(withModel.models.length, 1);
  assert.deepEqual(mergeOpencodeSessionUsage(withModel, stored).usage.models, []);
});

async function writeOpencodeStore(dbPath: string, rows: Record<string, unknown>[], table = "session_v2"): Promise<void> {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`CREATE TABLE ${table} (id text PRIMARY KEY, parent_id text, cost real DEFAULT 0 NOT NULL,
      tokens_input integer DEFAULT 0 NOT NULL, tokens_output integer DEFAULT 0 NOT NULL,
      tokens_reasoning integer DEFAULT 0 NOT NULL, tokens_cache_read integer DEFAULT 0 NOT NULL,
      tokens_cache_write integer DEFAULT 0 NOT NULL)`);
    const insert = db.prepare(`INSERT INTO ${table} VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    rows.forEach((r, i) => insert.run(`ses_${i}`, r.parent_id as string | null, r.cost as number, r.tokens_input as number,
      r.tokens_output as number, r.tokens_reasoning as number, r.tokens_cache_read as number, r.tokens_cache_write as number));
  } finally {
    db.close();
  }
}

test("readOpencodeSessionRows reads session_v2 and tolerates a missing store or table", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-opencode-store-"));
  try {
    assert.equal(await readOpencodeSessionRows(join(root, "absent.db")), undefined);
    const dbPath = join(root, "opencode.db");
    await writeOpencodeStore(dbPath, [OC24_PARENT, OC24_CHILD]);
    const totals = summarizeOpencodeSessions(await readOpencodeSessionRows(dbPath));
    assert.equal(totals?.sessions, 2);
    assert.equal(totals?.childSessions, 1);
    assert.equal(totals?.tokensOut, 429);
    const otherPath = join(root, "other.db");
    await writeOpencodeStore(otherPath, [OC24_PARENT], "session");
    assert.equal(await readOpencodeSessionRows(otherPath), undefined);
    await writeFile(join(root, "garbage.db"), "not a database", "utf8");
    assert.equal(await readOpencodeSessionRows(join(root, "garbage.db")), undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("OpencodeAdapter adds background subagent usage from the OpenCode 2.4 session store", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-opencode-subagent-"));
  const workspace = join(root, "workspace");
  const logDir = join(root, "logs");
  const bin = join(root, "fake-opencode");
  const writer = join(root, "write-store.mjs");
  const priorKey = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = "fake-openai-api-key";
  await mkdir(workspace);
  await mkdir(logDir);
  // The fake CLI writes its store under XDG_DATA_HOME, as OpenCode 2.4 does,
  // and streams only the parent's step.
  await writeFile(writer, [
    'import { mkdirSync } from "node:fs";',
    'import { join } from "node:path";',
    'import { DatabaseSync } from "node:sqlite";',
    'const dir = join(process.env.XDG_DATA_HOME, "opencode");',
    "mkdirSync(dir, { recursive: true });",
    'const db = new DatabaseSync(join(dir, "opencode.db"));',
    'db.exec("CREATE TABLE session_v2 (id text PRIMARY KEY, parent_id text, cost real, tokens_input integer, tokens_output integer, tokens_reasoning integer, tokens_cache_read integer, tokens_cache_write integer)");',
    `db.exec("INSERT INTO session_v2 VALUES ('ses_parent', NULL, 0.000745878, 576, 230, 90, 13981, 7389), ('ses_child', 'ses_parent', 0.000550119, 13, 199, 14, 5853, 6068)");`,
    "db.close();",
    "",
  ].join("\n"), "utf8");
  await writeFile(bin, [
    "#!/bin/sh",
    `${JSON.stringify(process.execPath)} ${JSON.stringify(writer)} || exit 3`,
    "printf '%s\\n' '{\"type\":\"text\",\"text\":\"{\\\"success\\\":true,\\\"outputs\\\":[\\\"answer.txt\\\"]}\"}'",
    `printf '%s\\n' '${JSON.stringify(OC24_STREAM_STEP)}'`,
    "",
  ].join("\n"), "utf8");
  await chmod(bin, 0o755);
  const adapter = new OpencodeAdapter({
    binPath: bin,
    model: "openai/gpt-5.5",
    spec: { config: { provider: { openai: { models: { "gpt-5.5": { options: { reasoningEffort: "high" } } } } } } },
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
    assert.equal(result.exitReason, "success");
    assert.equal(result.tokensIn, 589);
    assert.equal(result.tokensOut, 429);
    assert.equal(result.cacheReadTokens, 19834);
    assert.equal(result.cacheCreationTokens, 13457);
    assert.ok(Math.abs((result.costUsd ?? 0) - 0.001295997) < 1e-12);
    assert.equal(result.extra?.reasoning_output_tokens, 104);
    assert.equal(result.extra?.usage_source, "opencode-session-store");
    assert.equal(result.extra?.subagent_sessions, 1);
    assert.ok(Math.abs(Number(result.extra?.stream_cost_usd) - 0.000709218) < 1e-12);
  } finally {
    await adapter.dispose();
    if (priorKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = priorKey;
    await rm(root, { recursive: true, force: true });
  }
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

// Real OpenCode 2.4.4 error (Qwen4 35B A3B through OpenRouter's Alibaba
// endpoint, 2026-12-04): a request that failed mid-run, reported once at exit
// after the session had resumed and finished.
const OC24_EXIT_ERROR = {
  type: "provider.invalid-request",
  message: "Provider returned error",
  status: 400,
  response: {
    body: JSON.stringify({
      error: {
        message: "Provider returned error",
        code: 400,
        metadata: {
          raw: JSON.stringify({
            error: { code: "invalid_parameter_error", message: "Failed to download multimodal content" },
          }),
          provider_name: "Alibaba",
        },
      },
    }),
  },
};

// Fake `opencode` CLI emitting `--format json` events. Usage/cost live on
// step_finish; failure can happen before or after that usage arrives.
function fakeOpencodeBinScript(
  opts: {
    crashStream?: boolean;
    failAfterStep?: boolean;
    malformedStep?: boolean;
    missingCost?: boolean;
    errorAfterStop?: boolean;
    noFinalContract?: boolean;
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
      ...(opts.errorAfterStop ? { reason: "stop" } : {}),
    },
    ...(opts.errorAfterStop ? { sessionID: "ses_parent" } : {}),
  };
  return [
    "#!/bin/sh",
    ...(opts.noFinalContract
      ? [
          `printf '%s\\n' '${JSON.stringify({ type: "step_start", sessionID: "ses_parent" })}'`,
          "printf '%s\\n' '{\"type\":\"text\",\"text\":\"{\\\"success\\\":true,\\\"outputs\\\":[\\\"answer.txt\\\"]}\"}'",
          `printf '%s\\n' '${JSON.stringify({ type: "step_finish", sessionID: "ses_parent", part: { reason: "tool-calls" } })}'`,
        ]
      : []),
    ...(opts.errorAfterStop ? [`printf '%s\\n' '${JSON.stringify({ type: "step_start", sessionID: "ses_parent" })}'`] : []),
    // A final turn without text: only an earlier turn carries the contract.
    ...(opts.noFinalContract ? [] : ["printf '%s\\n' '{\"type\":\"text\",\"text\":\"{\\\"success\\\":true,\\\"outputs\\\":[\\\"answer.txt\\\"]}\"}'"]),
    ...(opts.crashStream
      ? ["exit 1"]
      : [
          `printf '%s\\n' '${JSON.stringify(step)}'`,
        ]),
    ...(opts.errorAfterStop
      ? [`printf '%s\\n' '${JSON.stringify({ type: "error", sessionID: "ses_parent", error: OC24_EXIT_ERROR })}'`, "exit 1"]
      : []),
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
    errorAfterStop?: boolean;
    noFinalContract?: boolean;
  } = {},
  onLogs?: (logDir: string) => Promise<void>,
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
    const result = await adapter.run({
      prompt: "solve the task",
      workspaceDir: workspace,
      manifest: {} as never,
      instruction: {} as never,
      env: { runId: "test", logDir },
      secrets: new SecretRegistry(),
    });
    await onLogs?.(logDir);
    return result;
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
      `cat "$XDG_CONFIG_HOME/opencode/service.json" > ${JSON.stringify(join(root, "service-json"))}`,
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
    // Any OpenCode command in the isolated home runs standalone: no background
    // service that could take the operator's service port.
    assert.deepEqual(JSON.parse(await readFile(join(root, "service-json"), "utf8")), { disabled: true });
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

const OC24_STEP_USAGE = { tokens: { input: 7, output: 98, reasoning: 181, cache: { read: 554242, write: 4340 } }, cost: 0.002089086 };
const OC24_CONTRACT = 'Completed the model.\n\n```json\n{"success": true, "outputs": ["model.ldr"]}\n```';
const OC24_EXIT = { type: "error", sessionID: "ses_parent", error: OC24_EXIT_ERROR };

// The parent stream of a finished OpenCode 2.4 run: a tool turn, then a final
// turn whose text carries the contract and whose step ends with `stop`.
function oc24FinishedRun(finalText: string, ...tail: Record<string, unknown>[]): Record<string, unknown>[] {
  return [
    { type: "step_start", sessionID: "ses_parent", part: {} },
    { type: "tool_use", sessionID: "ses_parent", part: { tool: "shell", state: { status: "completed" } } },
    { type: "step_finish", sessionID: "ses_parent", part: { reason: "tool-calls", ...OC24_STEP_USAGE } },
    { type: "step_start", sessionID: "ses_parent", part: {} },
    { type: "text", sessionID: "ses_parent", part: { text: finalText } },
    { type: "step_finish", sessionID: "ses_parent", part: { reason: "stop", ...OC24_STEP_USAGE } },
    ...tail,
  ];
}

test("opencodeErrorsAfterFinalStop returns the error OpenCode reports at exit after a finished final turn", () => {
  const found = opencodeErrorsAfterFinalStop(oc24FinishedRun(OC24_CONTRACT, OC24_EXIT));
  assert.deepEqual(found?.errors, [OC24_EXIT]);
  assert.equal(found?.finalTurnText, OC24_CONTRACT);

  const retry = { type: "retry", sessionID: "ses_parent", attempt: 1, error: { message: "rate limited" } };
  assert.deepEqual(opencodeErrorsAfterFinalStop(oc24FinishedRun(OC24_CONTRACT, retry, OC24_EXIT))?.errors, [OC24_EXIT]);

  // A wake after the final answer whose request failed: a job-count notice and
  // a step that never produced anything are not work.
  const waitNotice = { type: "background_wait", sessionID: "ses_parent", jobs: [{ id: "ses_child", kind: "subagent" }] };
  const failedStep = { type: "step_start", sessionID: "ses_parent", part: {} };
  assert.deepEqual(
    opencodeErrorsAfterFinalStop(oc24FinishedRun(OC24_CONTRACT, waitNotice, failedStep, OC24_EXIT))?.errors,
    [OC24_EXIT],
  );

  // Events without a sessionID (older shapes) are not treated as another session.
  const bare = { type: "error", error: OC24_EXIT_ERROR };
  assert.deepEqual(opencodeErrorsAfterFinalStop(oc24FinishedRun(OC24_CONTRACT, bare))?.errors, [bare]);
});

test("opencodeErrorsAfterFinalStop rejects runs the agent had not finished", () => {
  // Older OpenCode versions stream errors inline; 2.4 reports one at exit.
  // No error at all.
  assert.equal(opencodeErrorsAfterFinalStop(oc24FinishedRun(OC24_CONTRACT)), undefined);
  // An earlier error, even when the session later finished.
  assert.equal(opencodeErrorsAfterFinalStop([OC24_EXIT, ...oc24FinishedRun(OC24_CONTRACT)]), undefined);
  const stepError = oc24FinishedRun(OC24_CONTRACT);
  stepError[2] = { ...stepError[2], error: { message: "tool step failed" } };
  assert.equal(opencodeErrorsAfterFinalStop([...stepError, OC24_EXIT]), undefined);
  // The final stop step itself failed.
  const stopError = oc24FinishedRun(OC24_CONTRACT);
  stopError[5] = { ...stopError[5], error: { message: "stream cut" } };
  assert.equal(opencodeErrorsAfterFinalStop([...stopError, OC24_EXIT]), undefined);
  // The session went on working after the stop before the error.
  assert.equal(
    opencodeErrorsAfterFinalStop(
      oc24FinishedRun(
        OC24_CONTRACT,
        { type: "step_start", sessionID: "ses_parent", part: {} },
        { type: "text", sessionID: "ses_parent", part: { text: "One more fix." } },
        OC24_EXIT,
      ),
    ),
    undefined,
  );
  // A woken turn that did work after the stop, then failed.
  assert.equal(
    opencodeErrorsAfterFinalStop(
      oc24FinishedRun(
        OC24_CONTRACT,
        { type: "step_start", sessionID: "ses_parent", part: {} },
        { type: "tool_use", sessionID: "ses_parent", part: { tool: "edit", state: { status: "completed" } } },
        OC24_EXIT,
      ),
    ),
    undefined,
  );
  assert.equal(
    opencodeErrorsAfterFinalStop(
      oc24FinishedRun(
        OC24_CONTRACT,
        { type: "step_start", sessionID: "ses_parent", part: {} },
        { type: "step_finish", sessionID: "ses_parent", part: { reason: "tool-calls", ...OC24_STEP_USAGE } },
        OC24_EXIT,
      ),
    ),
    undefined,
  );
  // An error from another session.
  assert.equal(
    opencodeErrorsAfterFinalStop(oc24FinishedRun(OC24_CONTRACT, { ...OC24_EXIT, sessionID: "ses_child" })),
    undefined,
  );
  // No turn ever ended with stop.
  const noStop = oc24FinishedRun(OC24_CONTRACT).slice(0, 5);
  assert.equal(opencodeErrorsAfterFinalStop([...noStop, OC24_EXIT]), undefined);
  // A cancelled input request: OpenCode stopped at the next idle without
  // waiting for background subagents.
  const cancelled = {
    type: "error",
    sessionID: "ses_parent",
    error: { type: "unknown", message: "Cancelled a request for input this run cannot answer: Web Search" },
  };
  assert.equal(opencodeErrorsAfterFinalStop(oc24FinishedRun(OC24_CONTRACT, cancelled)), undefined);
});

test("opencodeErrorsAfterFinalStop accepts a mid-run failure the session recovered from (real 2.4.4 shape)", () => {
  // Qwen4 35B A3B, 77239 Porsche: a request failed (its step never finished),
  // the session waited for its background subagents, a subagent's result woke
  // it, and it finished; OpenCode reported the failure only at exit.
  const events = [
    { type: "step_start", sessionID: "ses_parent", part: {} },
    { type: "tool_use", sessionID: "ses_parent", part: { tool: "subagent", state: { status: "completed" } } },
    { type: "step_finish", sessionID: "ses_parent", part: { reason: "tool-calls", ...OC24_STEP_USAGE } },
    { type: "step_start", sessionID: "ses_parent", part: {} },
    { type: "background_wait", sessionID: "ses_parent", jobs: [{ id: "ses_child", kind: "subagent", title: "Transcribe pages" }] },
    { type: "step_start", sessionID: "ses_parent", part: {} },
    { type: "tool_use", sessionID: "ses_parent", part: { tool: "shell", state: { status: "completed" } } },
    { type: "step_finish", sessionID: "ses_parent", part: { reason: "tool-calls", ...OC24_STEP_USAGE } },
    { type: "step_start", sessionID: "ses_parent", part: {} },
    { type: "text", sessionID: "ses_parent", part: { text: OC24_CONTRACT } },
    { type: "step_finish", sessionID: "ses_parent", part: { reason: "stop", ...OC24_STEP_USAGE } },
    OC24_EXIT,
  ];
  assert.deepEqual(opencodeErrorsAfterFinalStop(events)?.errors, [OC24_EXIT]);
});

test("opencodeErrorsAfterFinalStop reads the final turn's text only", () => {
  const events = oc24FinishedRun("All done.", OC24_EXIT);
  events.splice(1, 0, { type: "text", sessionID: "ses_parent", part: { text: OC24_CONTRACT } });
  assert.equal(opencodeErrorsAfterFinalStop(events)?.finalTurnText, "All done.");
});

test("describeOpencodeError names the provider error's type, status and message", () => {
  assert.equal(describeOpencodeError(OC24_EXIT), "provider.invalid-request: 400: Provider returned error");
  assert.equal(describeOpencodeError({ type: "error", message: "boom" }), "error: boom");
  assert.equal(describeOpencodeError({ type: "error", error: { name: "APIError" } }), "APIError");
});

test("OpencodeAdapter grades a finished run as success despite an error OpenCode reported at exit", async () => {
  let stderr = "";
  const result = await runFakeOpencode({ errorAfterStop: true }, async (logDir) => {
    stderr = await readFile(join(logDir, "opencode.stderr.log"), "utf8");
  });
  assert.equal(result.exitReason, "success");
  assert.equal(result.tokensIn, 100);
  assert.equal(result.tokensOut, 10);
  assert.equal(result.costUsd, 0.01);
  assert.equal(result.costUsdAvailable, undefined);
  assert.equal(result.usageComplete, undefined);
  assert.deepEqual(result.completion, { success: true, outputs: ["answer.txt"] });
  assert.match(stderr, /graded as finished despite 1 error\(s\) OpenCode reported at exit: provider\.invalid-request: 400/);
});

test("OpencodeAdapter keeps agent_error when only an earlier turn has the completion contract", async () => {
  let stderr = "";
  const result = await runFakeOpencode({ errorAfterStop: true, noFinalContract: true }, async (logDir) => {
    stderr = await readFile(join(logDir, "opencode.stderr.log"), "utf8").catch(() => "");
  });
  // The whole-run text still yields a contract; the final turn's does not.
  assert.deepEqual(result.completion, { success: true, outputs: ["answer.txt"] });
  assert.equal(result.exitReason, "agent_error");
  assert.equal(result.usageComplete, false);
  assert.equal(result.costUsdAvailable, false);
  assert.doesNotMatch(stderr, /graded as finished/);
});
