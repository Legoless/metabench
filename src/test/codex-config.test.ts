import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildCodexProvenance,
  codexConfigArgs,
  codexEventMessage,
  codexLoginPlan,
  codexMcpEnvConfigArgs,
  codexMcpEnvironment,
  codexSetupPlan,
  codexSettings,
  hasCodexAuth,
  hasCodexWork,
  isCodexMetadataFallback,
  parseCodexConfigEnv,
  planCodexSetup,
  type CodexExtensionSpec,
} from "../adapters/codex-config.js";
import { getAdapter, listAdapters } from "../adapters/registry.js";
import { HarnessPluginProvenanceSchema } from "../results/schema.js";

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
  // Regression: a bare codex run must still build an isolated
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
  assert.throws(() => parseCodexConfigEnv("not json"), /valid configuration JSON/);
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
    mcpServers: [{ name: "fs", command: "npx", args: ["@mcp/fs"], env: { API_KEY: "FS_API_KEY" } }],
  };
  assert.deepEqual(
    planCodexSetup(spec).map((c) => c.args),
    [
      ["plugin", "marketplace", "add", "openai/codex-plugins"],
      ["plugin", "add", "reviewer@codex-plugins"],
      ["mcp", "add", "fs", "--", "npx", "@mcp/fs"],
    ],
  );
  assert.deepEqual(planCodexSetup(spec).map((command) => command.label), [
    "plugin marketplace add 1",
    "plugin add 1",
    "mcp add fs",
  ]);
  assert.ok(!planCodexSetup(spec).some((command) =>
    command.label.includes("openai/codex-plugins") || command.label.includes("reviewer@codex-plugins")));
  assert.deepEqual(codexMcpEnvConfigArgs(spec), [
    "-c",
    'mcp_servers.fs.env_vars=["API_KEY"]',
  ]);
  assert.deepEqual(codexMcpEnvironment(spec, { FS_API_KEY: "secret" }), { API_KEY: "secret" });
  assert.deepEqual(codexMcpEnvironment(spec, {}), {});
  assert.throws(
    () => planCodexSetup({ mcpServers: [{ name: "bad", command: "x", env: { API_KEY: "fake-secret" } }] }),
    (error: unknown) => {
      assert.match((error as Error).message, /environment-variable names/);
      assert.equal((error as Error).message.includes("fake-secret"), false);
      return true;
    },
  );
  assert.throws(
    () => codexMcpEnvironment({ mcpServers: [
      { name: "one", command: "x", env: { API_KEY: "FIRST_KEY" } },
      { name: "two", command: "y", env: { API_KEY: "SECOND_KEY" } },
    ] }, { FIRST_KEY: "first", SECOND_KEY: "second" }),
    /maps to both/,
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

test("codexSettings records only explicit allowlisted values with Codex CLI precedence", () => {
  assert.equal(codexSettings(undefined), undefined);
  assert.equal(codexSettings({ unrelated: "private-value" }, ["--enable", "other-feature"]), undefined);
  assert.equal(codexSettings(undefined, ["--enable", "foo,ultracode", "--disable=ultracode,foo"]), undefined);
  assert.deepEqual(codexSettings({ model_reasoning_effort: '"ultra"', "features.ultracode": "true" }), {
    effort: "ultra", ultracode: true,
  });
  assert.deepEqual(codexSettings({ model_reasoning_effort: "high", "features.ultracode": "true" }, [
    "-c", "model_reasoning_effort='max'", "--enable", "ultracode", "--config", "features.ultracode=false",
  ]), { effort: "max", ultracode: true });
  assert.deepEqual(codexSettings(undefined, [
    "--config=model_reasoning_effort=low", "-cmodel_reasoning_effort=medium", "-c=model_reasoning_effort=xhigh",
    "--enable=ultracode", "--disable=ultracode", "--config=features.ultracode=true",
  ]), { effort: "xhigh", ultracode: false });
  const featureCases: [string[], boolean][] = [
    [["--enable", "ultracode", "--disable", "ultracode"], false],
    [["--disable", "ultracode", "--enable", "ultracode"], false],
    [["--enable", "ultracode", "--config", "features.ultracode=false"], true],
    [["--config", "features.ultracode=false", "--enable", "ultracode"], true],
    [["--disable", "ultracode", "--config", "features.ultracode=true"], false],
    [["--config", "features.ultracode=true", "--disable", "ultracode"], false],
  ];
  for (const [args, ultracode] of featureCases) {
    assert.deepEqual(codexSettings(undefined, args), { ultracode }, args.join(" "));
  }
  assert.deepEqual(codexSettings(undefined, ["--disable", "ultracode"]), { ultracode: false });
  assert.equal(codexSettings({ model_reasoning_effort: "high", "features.ultracode": "true" }, [
    "--config", "model_reasoning_effort=unsupported-private-value", "--config", 'features.ultracode="false"',
  ]), undefined, "Unsupported overrides must not leave earlier values looking effective");
  assert.deepEqual(codexSettings({ "features.ultracode": "true" }, [
    "--disable", "ultracode", "--", "--enable", "ultracode",
  ]), { ultracode: false });
  assert.equal(codexSettings(undefined, ["--config", "irrelevant=private-value", "--enable"]), undefined);
});

test("codexConfigArgs: rejects secret-bearing literal overrides before argv construction", () => {
  const literal = "fake-literal-secret";
  assert.throws(
    () => codexConfigArgs({ "mcp_servers.service.http_headers.Authorization": literal }),
    (error: unknown) => {
      assert.match((error as Error).message, /environment-variable reference/);
      assert.match((error as Error).message, /mcpServers\[\]\.env/);
      assert.equal((error as Error).message.includes(literal), false);
      return true;
    },
  );
  assert.throws(() => codexConfigArgs({ "provider.key": literal }), /secret-bearing/);
});

test("codexConfigArgs: rejects nested composite secrets without echoing them", () => {
  const literal = "Bearer nested-fake-secret";
  for (const value of [
    `{ Authorization = "${literal}" }`,
    `{ http_headers = { "X-Api-Key" = "${literal}" } }`,
    `{ "Authoriza\\u0074ion" = "${literal}" }`,
    JSON.stringify({ http_headers: { Authorization: literal } }),
    `[{ name = "remote", credential = "${literal}" }]`,
  ]) {
    assert.throws(
      () => codexConfigArgs({ "mcp_servers.service.http_headers": value }),
      (error: unknown) => {
        assert.match((error as Error).message, /secret-bearing/);
        assert.equal((error as Error).message.includes(literal), false);
        assert.equal((error as Error).message.includes(value), false);
        return true;
      },
    );
  }
});

test("codexConfigArgs: preserves non-secret composite overrides", () => {
  assert.deepEqual(codexConfigArgs({
    sandbox_workspace_write: `{ network_access = true, writable_roots = ["/tmp"] }`,
    features: `["shell_tool", "web_search"]`,
    model_catalog: JSON.stringify({ primary: { model: "gpt-5.6-sol", enabled: true } }),
  }), [
    "-c", `sandbox_workspace_write={ network_access = true, writable_roots = ["/tmp"] }`,
    "-c", `features=["shell_tool", "web_search"]`,
    "-c", `model_catalog={"primary":{"model":"gpt-5.6-sol","enabled":true}}`,
  ]);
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

test("buildCodexProvenance: records installed extensions, safe settings and an unchanged config digest", () => {
  const prov = buildCodexProvenance({
    configDir: "/tmp/codex-home",
    spec: {
      marketplaces: ["openai/codex-plugins", "/Users/alice/private/local-market"],
      mcpServers: [{ name: "fs", command: "x" }],
      config: { sandbox_mode: "workspace-write", model_reasoning_effort: "high" },
    },
    pluginListJson: JSON.stringify({
      installed: [
        { pluginId: "reviewer@codex-plugins", version: "1.0.0", enabled: true },
        { nope: true },
      ],
      available: [],
    }),
    skills: [{ name: "probe", content_sha256: "b".repeat(64) }],
    marketplaces: [
      { source: "openai/codex-plugins" },
      { source: "local-market", content_sha256: "c".repeat(64) },
    ],
  });
  assert.equal(prov.schema, "metabench/harness-extensions/v2");
  assert.equal("config_dir" in prov, false);
  assert.equal("config" in prov, false);
  assert.deepEqual(prov.installed, [{ id: "reviewer@codex-plugins", version: "1.0.0", enabled: true }]);
  assert.deepEqual(prov.marketplaces, [
    { source: "openai/codex-plugins" },
    { source: "local-market", content_sha256: "c".repeat(64) },
  ]);
  assert.deepEqual(prov.mcp_servers, ["fs"]);
  assert.deepEqual(prov.skills, [{ name: "probe", content_sha256: "b".repeat(64) }]);
  assert.deepEqual(prov.config_keys, ["model_reasoning_effort", "sandbox_mode"]);
  assert.equal(prov.config_sha256, "5b54e3344975010d2b1b85977f6d2e456f3f310cf470439702ec8784884d54db");
  assert.deepEqual(prov.settings, { effort: "high" });

  const reordered = buildCodexProvenance({
    configDir: "/another/host/path",
    spec: { config: { model_reasoning_effort: "high", sandbox_mode: "workspace-write" } },
    pluginListJson: "[]",
    skills: [],
  });
  assert.equal(reordered.config_sha256, prov.config_sha256);

  // garbage / no installed key degrades to []
  const empty = buildCodexProvenance({
    configDir: "/tmp/x",
    spec: {},
    pluginListJson: "not json",
    skills: [],
  });
  assert.deepEqual(empty.installed, []);
  assert.deepEqual(empty.marketplaces, []);
  assert.equal(empty.config_keys, undefined);
  assert.equal(empty.config_sha256, undefined);
  assert.equal(empty.settings, undefined);
});

test("Codex settings provenance roundtrips strictly without raw configuration or arguments", () => {
  const prov = buildCodexProvenance({
    configDir: "/tmp/private-config-path", spec: { config: { model_reasoning_effort: "high" } },
    pluginListJson: "[]", skills: [],
    extraArgs: ["--config", "model_reasoning_effort=ultra", "--disable", "ultracode", "--config", "unrelated=private-extra-value"],
  });
  assert.deepEqual(HarnessPluginProvenanceSchema.parse(JSON.parse(JSON.stringify(prov))).settings, {
    effort: "ultra", ultracode: false,
  });
  assert.equal(JSON.stringify(prov).includes("private-extra-value"), false);
  assert.equal(JSON.stringify(prov).includes("private-config-path"), false);
  for (const settings of [{ effort: "unknown" }, { ultracode: "true" }, { arbitrary: "private-value" }, ["ultra"]]) {
    assert.equal(HarnessPluginProvenanceSchema.safeParse({ ...prov, settings }).success, false);
  }
});

test("registry: codex is registered as a harness named 'codex'", () => {
  assert.ok(listAdapters().includes("codex"));
  assert.equal(getAdapter("codex").name, "codex");
});
