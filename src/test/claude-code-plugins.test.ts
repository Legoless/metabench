import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildPluginProvenance,
  hasPluginWork,
  planPluginSetup,
  type ClaudeCodePluginSpec,
} from "../adapters/claude-code-plugins.js";
import { getAdapter, listAdapters } from "../adapters/registry.js";

const RUFLO: ClaudeCodePluginSpec = {
  marketplaces: ["ruvnet/ruflo"],
  install: ["ruflo-core@ruflo"],
  mcpServers: [{ name: "ruflo", command: "npx", args: ["ruflo@latest", "mcp", "start"] }],
};

test("hasPluginWork: false for undefined / empty, true when anything is set", () => {
  assert.equal(hasPluginWork(undefined), false);
  assert.equal(hasPluginWork({}), false);
  assert.equal(hasPluginWork({ marketplaces: [] }), false);
  assert.equal(hasPluginWork({ marketplaces: ["x"] }), true);
  assert.equal(hasPluginWork({ install: ["x"] }), true);
  assert.equal(hasPluginWork({ mcpServers: [{ name: "x" }] }), true);
});

test("planPluginSetup: marketplaces, then installs, then MCP — all user scope", () => {
  const cmds = planPluginSetup(RUFLO);
  assert.deepEqual(
    cmds.map((c) => c.args),
    [
      ["plugin", "marketplace", "add", "ruvnet/ruflo", "--scope", "user"],
      ["plugin", "install", "ruflo-core@ruflo", "--scope", "user"],
      ["mcp", "add", "ruflo", "--scope", "user", "--", "npx", "ruflo@latest", "mcp", "start"],
    ],
  );
  // Every install is user scope (so it loads + is trusted in the isolated dir).
  for (const c of cmds) assert.ok(c.args.includes("user"), `expected user scope: ${c.label}`);
});

test("planPluginSetup: stdio MCP places name before the -- command delimiter, env via -e", () => {
  const cmds = planPluginSetup({
    mcpServers: [{ name: "svc", command: "node", args: ["server.js"], env: { API_KEY: "k", DEBUG: "1" } }],
  });
  assert.deepEqual(cmds[0]!.args, [
    "mcp",
    "add",
    "svc",
    "-e",
    "API_KEY=k",
    "-e",
    "DEBUG=1",
    "--scope",
    "user",
    "--",
    "node",
    "server.js",
  ]);
});

test("planPluginSetup: http/sse MCP uses --transport + url, no -- delimiter", () => {
  const cmds = planPluginSetup({
    mcpServers: [{ name: "remote", transport: "http", url: "https://mcp.example.com/mcp" }],
  });
  assert.deepEqual(cmds[0]!.args, [
    "mcp",
    "add",
    "--transport",
    "http",
    "remote",
    "https://mcp.example.com/mcp",
    "--scope",
    "user",
  ]);
});

test("planPluginSetup: empty spec yields no commands", () => {
  assert.deepEqual(planPluginSetup({}), []);
});

test("planPluginSetup: http/sse MCP without a url throws (no empty positional arg)", () => {
  assert.throws(
    () => planPluginSetup({ mcpServers: [{ name: "remote", transport: "http" }] }),
    /no url/,
  );
});

test("planPluginSetup: stdio MCP without a command throws", () => {
  assert.throws(() => planPluginSetup({ mcpServers: [{ name: "svc" }] }), /no command/);
});

test("buildPluginProvenance: parses claude list JSON; degrades to [] on garbage", () => {
  const prov = buildPluginProvenance({
    configDir: "/tmp/iso",
    pluginListJson: JSON.stringify([
      { id: "ruflo-core@ruflo", version: "1.2.3", scope: "user", enabled: true },
      { name: "fallback-id", version: "0.1.0" },
      { nope: true },
    ]),
    marketplaceListJson: JSON.stringify([
      // Real claude shape: `source` is the type, `repo` is the locator.
      { name: "ruflo", source: "github", repo: "ruvnet/ruflo", installLocation: "/tmp/x" },
      { url: "https://x/y" },
    ]),
    mcpServerNames: ["ruflo"],
  });
  assert.equal(prov.config_dir, "/tmp/iso");
  assert.deepEqual(prov.installed, [
    { id: "ruflo-core@ruflo", version: "1.2.3", enabled: true },
    { id: "fallback-id", version: "0.1.0" },
  ]);
  assert.deepEqual(prov.marketplaces, [{ name: "ruflo", source: "ruvnet/ruflo" }, { source: "https://x/y" }]);
  assert.deepEqual(prov.mcp_servers, ["ruflo"]);

  const empty = buildPluginProvenance({
    configDir: "/tmp/iso",
    pluginListJson: "not json",
    marketplaceListJson: "",
    mcpServerNames: [],
  });
  assert.deepEqual(empty.installed, []);
  assert.deepEqual(empty.marketplaces, []);
});

test("registry: claude-code-ruflo is registered as a distinct named harness", () => {
  assert.ok(listAdapters().includes("claude-code-ruflo"));
  const ruflo = getAdapter("claude-code-ruflo");
  assert.equal(ruflo.name, "claude-code-ruflo");
  // Bare claude-code keeps its identity (no plugin work, no name override).
  assert.equal(getAdapter("claude-code").name, "claude-code");
});
