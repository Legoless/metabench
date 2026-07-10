import { test } from "node:test";
import assert from "node:assert/strict";
import {
  accumulateOpencodeUsage,
  buildOpencodeProvenance,
  detectedProviderAuth,
  extractOpencodeText,
  hasOpencodeAuth,
  hasOpencodeError,
  hasOpencodeWork,
  opencodeSetupPlan,
  parseOpencodeEvents,
  planOpencodePlugins,
} from "../adapters/opencode-config.js";
import { getAdapter, listAdapters } from "../adapters/registry.js";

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
  assert.deepEqual(
    planOpencodePlugins({ plugins: ["@acme/oc-plugin", "another"] }).map((c) => c.args),
    [["plugin", "@acme/oc-plugin"], ["plugin", "another"]],
  );
  assert.deepEqual(planOpencodePlugins({}), []);
});

test("auth: detected from provider env keys OR a config-defined provider", () => {
  assert.deepEqual(detectedProviderAuth({}), []);
  assert.deepEqual(detectedProviderAuth({ OPENAI_API_KEY: "x", FOO: "y" }), ["OPENAI_API_KEY"]);
  assert.equal(hasOpencodeAuth({}, {}), false);
  assert.equal(hasOpencodeAuth({ ANTHROPIC_API_KEY: "x" }, {}), true);
  // a config that defines its own provider is allowed even with no known env key
  assert.equal(hasOpencodeAuth({}, { config: { provider: { myco: {} } } }), true);
});

test("parseOpencodeEvents: tolerates a JSON array doc, JSONL, and garbage", () => {
  const arr = parseOpencodeEvents('[{"type":"text","text":"hi"},{"type":"step_finish","cost":0.01}]');
  assert.equal(arr.length, 2);
  const jsonl = parseOpencodeEvents('{"type":"text","text":"a"}\n\n{"type":"step_finish","cost":0.02}\n');
  assert.equal(jsonl.length, 2);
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
});

test("accumulateOpencodeUsage: tolerates a flattened top-level shape too", () => {
  const events = parseOpencodeEvents(
    '[{"type":"step_finish","cost":0.01,"tokens":{"input":100,"output":5,"cache":{"read":0,"write":0}}}]',
  );
  const u = accumulateOpencodeUsage(events);
  assert.equal(u.tokensIn, 100);
  assert.equal(u.tokensOut, 5);
  assert.ok(Math.abs(u.costUsd - 0.01) < 1e-9);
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

test("buildOpencodeProvenance: plugins->installed, mcp from config.mcp, config recorded", () => {
  const prov = buildOpencodeProvenance({
    configDir: "/tmp/oc-home",
    spec: {
      config: { model: "openai/gpt-5", mcp: { fs: { type: "local" }, web: { type: "remote" } } },
      plugins: ["@acme/p"],
    },
    skills: [{ name: "probe", source: "/abs/probe" }],
  });
  assert.equal(prov.config_dir, "/tmp/oc-home");
  assert.deepEqual(prov.marketplaces, []);
  assert.deepEqual(prov.installed, [{ id: "@acme/p" }]);
  assert.deepEqual(prov.mcp_servers.sort(), ["fs", "web"]);
  assert.deepEqual(prov.skills, [{ name: "probe", source: "/abs/probe" }]);
  assert.deepEqual(prov.config, { model: "openai/gpt-5", mcp: { fs: { type: "local" }, web: { type: "remote" } } });
});

test("registry: opencode is registered as a harness named 'opencode'", () => {
  assert.ok(listAdapters().includes("opencode"));
  assert.equal(getAdapter("opencode").name, "opencode");
});
