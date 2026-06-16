import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildCodexProvenance,
  codexConfigArgs,
  codexLoginPlan,
  hasCodexAuth,
  hasCodexWork,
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
