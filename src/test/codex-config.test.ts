import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildCodexProvenance,
  codexConfigArgs,
  codexEventMessage,
  codexLoginPlan,
  codexSetupPlan,
  hasCodexAuth,
  hasCodexWork,
  isCodexMetadataFallback,
  parseCodexConfigEnv,
  planCodexSetup,
  type CodexExtensionSpec,
} from "../adapters/codex-config.js";
import { getAdapter, listAdapters } from "../adapters/registry.js";

test("hasCodexWork: false for empty, true when any surface is set", () => {
  assert.equal(hasCodexWork(undefined), false);
  assert.equal(hasCodexWork({}), false);
  assert.equal(hasCodexWork({ skills: [], plugins: [], marketplaces: [] }), false);
  assert.equal(hasCodexWork({ config: {} }), false);
  assert.equal(hasCodexWork({ marketplaces: ["x"] }), true);
  assert.equal(hasCodexWork({ plugins: ["p@m"] }), true);
  assert.equal(hasCodexWork({ mcpServers: [{ name: "x" }] }), true);
  assert.equal(hasCodexWork({ skills: [{ source: "/s" }] }), true);
  assert.equal(hasCodexWork({ config: { model_reasoning_effort: "high" } }), true);
});

test("codexSetupPlan: ALWAYS prepares the isolated home, even for a bare run", () => {
  // Regression: a bare codex run on the host path must still build an isolated
  // CODEX_HOME (never fall back to the operator's host ~/.codex).
  assert.deepEqual(codexSetupPlan(undefined), { prepareHome: true, installExtensions: false });
  assert.deepEqual(codexSetupPlan({}), { prepareHome: true, installExtensions: false });
  // Extensions are only installed when the spec actually defines work.
  assert.deepEqual(codexSetupPlan({ config: { model_reasoning_effort: "high" } }), {
    prepareHome: true,
    installExtensions: true,
  });
  assert.equal(codexSetupPlan({ skills: [{ source: "/s" }] }).installExtensions, true);
});

test("parseCodexConfigEnv: JSON object -> TOML override map; coerces, validates", () => {
  assert.equal(parseCodexConfigEnv(undefined), undefined);
  assert.equal(parseCodexConfigEnv("  "), undefined);
  assert.equal(parseCodexConfigEnv("{}"), undefined);
  assert.deepEqual(parseCodexConfigEnv('{"model_reasoning_effort":"high"}'), {
    model_reasoning_effort: "high",
  });
  // non-string values are JSON-encoded so codex parses them as TOML
  assert.deepEqual(parseCodexConfigEnv('{"a":1,"b":true}'), { a: "1", b: "true" });
  // feeds straight into codexConfigArgs
  assert.deepEqual(
    codexConfigArgs(parseCodexConfigEnv('{"model_reasoning_effort":"high"}')),
    ["-c", "model_reasoning_effort=high"],
  );
  assert.throws(() => parseCodexConfigEnv("not json"), /not valid JSON/);
  assert.throws(() => parseCodexConfigEnv("[1,2]"), /must be a JSON object/);
});

test("isCodexMetadataFallback: detects the unrecognized-model fallback notice", () => {
  assert.equal(isCodexMetadataFallback(undefined), false);
  assert.equal(isCodexMetadataFallback(""), false);
  assert.equal(isCodexMetadataFallback("everything is fine"), false);
  // the exact notices codex emits for an unrecognized id (the gpt-5-codex decline cause)
  assert.equal(
    isCodexMetadataFallback("Model metadata for `gpt-5-codex` not found. Defaulting to fallback metadata; this can degrade performance and cause issues."),
    true,
  );
  assert.equal(isCodexMetadataFallback("Defaulting to fallback metadata"), true);
  assert.equal(isCodexMetadataFallback("model metadata for gpt-9 NOT FOUND"), true);
});

test("codexEventMessage: reads the REAL codex event shape the detector fires on", () => {
  // The exact event codex emits on the --json stdout stream for an unrecognized id
  // (verified against captured transcripts) — locks that the detector reads the
  // stream codex actually uses, not just that the matcher works on a raw string.
  const realEvent = {
    type: "item.completed",
    item: {
      id: "item_0",
      type: "error",
      message: "Model metadata for `gpt-5-codex` not found. Defaulting to fallback metadata; this can degrade performance and cause issues.",
    },
  };
  assert.equal(isCodexMetadataFallback(codexEventMessage(realEvent)), true);
  // top-level message and the empty cases
  assert.equal(codexEventMessage({ message: "hi" }), "hi");
  assert.equal(codexEventMessage({ type: "turn.completed" }), undefined);
});

test("planCodexSetup: marketplaces, then plugins, then MCP", () => {
  const spec: CodexExtensionSpec = {
    marketplaces: ["openai/codex-plugins"],
    plugins: ["reviewer@codex-plugins"],
    mcpServers: [{ name: "fs", command: "npx", args: ["@mcp/fs"], env: { ROOT: "/w" } }],
  };
  assert.deepEqual(
    planCodexSetup(spec).map((c) => c.args),
    [
      ["plugin", "marketplace", "add", "openai/codex-plugins"],
      ["plugin", "add", "reviewer@codex-plugins"],
      ["mcp", "add", "fs", "--env", "ROOT=/w", "--", "npx", "@mcp/fs"],
    ],
  );
});

test("planCodexSetup: http MCP uses --url + bearer-token-env-var, no -- delimiter", () => {
  const cmds = planCodexSetup({
    mcpServers: [{ name: "remote", url: "https://mcp.example.com/mcp", bearerTokenEnvVar: "TOK" }],
  });
  assert.deepEqual(cmds[0]!.args, [
    "mcp",
    "add",
    "remote",
    "--url",
    "https://mcp.example.com/mcp",
    "--bearer-token-env-var",
    "TOK",
  ]);
});

test("planCodexSetup: stdio MCP without a command throws", () => {
  assert.throws(() => planCodexSetup({ mcpServers: [{ name: "bad" }] }), /neither a url nor a command/);
});

test("codexConfigArgs: emits -c key=value per entry", () => {
  assert.deepEqual(codexConfigArgs(undefined), []);
  assert.deepEqual(
    codexConfigArgs({ model_reasoning_effort: "high", sandbox_mode: "workspace-write" }),
    ["-c", "model_reasoning_effort=high", "-c", "sandbox_mode=workspace-write"],
  );
});

test("hasCodexAuth / codexLoginPlan: env token only, api key preferred over access token", () => {
  assert.equal(hasCodexAuth({}), false);
  assert.equal(hasCodexAuth({ OPENAI_API_KEY: "sk" }), true);
  assert.equal(hasCodexAuth({ CODEX_ACCESS_TOKEN: "t" }), true);
  assert.equal(codexLoginPlan({}), null);
  assert.deepEqual(codexLoginPlan({ OPENAI_API_KEY: "sk" }), { args: ["login", "--with-api-key"], token: "sk" });
  assert.deepEqual(codexLoginPlan({ CODEX_ACCESS_TOKEN: "t" }), {
    args: ["login", "--with-access-token"],
    token: "t",
  });
  // api key wins when both are set
  assert.deepEqual(codexLoginPlan({ OPENAI_API_KEY: "sk", CODEX_ACCESS_TOKEN: "t" }), {
    args: ["login", "--with-api-key"],
    token: "sk",
  });
});

test("buildCodexProvenance: installed from {installed:[...]}, marketplaces+config from spec", () => {
  const prov = buildCodexProvenance({
    configDir: "/tmp/codex-home",
    spec: {
      marketplaces: ["openai/codex-plugins"],
      mcpServers: [{ name: "fs", command: "x" }],
      config: { model_reasoning_effort: "high" },
    },
    pluginListJson: JSON.stringify({
      installed: [
        { pluginId: "reviewer@codex-plugins", version: "1.0.0", enabled: true },
        { nope: true },
      ],
      available: [],
    }),
    skills: [{ name: "probe", source: "/abs/probe" }],
  });
  assert.equal(prov.config_dir, "/tmp/codex-home");
  assert.deepEqual(prov.installed, [{ id: "reviewer@codex-plugins", version: "1.0.0", enabled: true }]);
  assert.deepEqual(prov.marketplaces, [{ source: "openai/codex-plugins" }]);
  assert.deepEqual(prov.mcp_servers, ["fs"]);
  assert.deepEqual(prov.skills, [{ name: "probe", source: "/abs/probe" }]);
  assert.deepEqual(prov.config, { model_reasoning_effort: "high" });

  // garbage / no installed key degrades to []
  const empty = buildCodexProvenance({
    configDir: "/tmp/x",
    spec: {},
    pluginListJson: "not json",
    skills: [],
  });
  assert.deepEqual(empty.installed, []);
  assert.deepEqual(empty.marketplaces, []);
  assert.equal(empty.config, undefined);
});

test("registry: codex is registered as a harness named 'codex'", () => {
  assert.ok(listAdapters().includes("codex"));
  assert.equal(getAdapter("codex").name, "codex");
});
