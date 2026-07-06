import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildPluginProvenance,
  hasExplicitAuth,
  hasPluginWork,
  parseSkillsEnv,
  planPluginSetup,
  planSkillInstalls,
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
  assert.equal(hasPluginWork({ skills: [] }), false);
  assert.equal(hasPluginWork({ marketplaces: ["x"] }), true);
  assert.equal(hasPluginWork({ install: ["x"] }), true);
  assert.equal(hasPluginWork({ mcpServers: [{ name: "x" }] }), true);
  assert.equal(hasPluginWork({ skills: [{ source: "/s/foo" }] }), true);
});

test("planSkillInstalls: name defaults to source basename; dest under <configDir>/skills", () => {
  assert.deepEqual(planSkillInstalls([{ source: "/abs/skills/foo" }], "/cfg"), [
    { name: "foo", source: "/abs/skills/foo", dest: "/cfg/skills/foo" },
  ]);
  // trailing slash stripped, explicit name wins
  assert.deepEqual(planSkillInstalls([{ source: "/abs/bar/", name: "renamed" }], "/cfg"), [
    { name: "renamed", source: "/abs/bar/", dest: "/cfg/skills/renamed" },
  ]);
});

test("planSkillInstalls: duplicate resolved names are rejected (no silent overwrite)", () => {
  assert.throws(
    () => planSkillInstalls([{ source: "/a/foo" }, { source: "/b/foo" }], "/cfg"),
    /duplicate skill name "foo"/,
  );
});

test("parseSkillsEnv: splits a ':'-separated path list, drops empties", () => {
  assert.deepEqual(parseSkillsEnv(undefined), []);
  assert.deepEqual(parseSkillsEnv(""), []);
  assert.deepEqual(parseSkillsEnv("/a/foo: /b/bar :"), [{ source: "/a/foo" }, { source: "/b/bar" }]);
});

test("hasExplicitAuth: true only for a config-dir-independent auth strategy", () => {
  assert.equal(hasExplicitAuth({}), false);
  assert.equal(hasExplicitAuth({ ANTHROPIC_API_KEY: "" }), false);
  assert.equal(hasExplicitAuth({ ANTHROPIC_API_KEY: "sk-x" }), true);
  assert.equal(hasExplicitAuth({ CLAUDE_CODE_OAUTH_TOKEN: "tok" }), true);
  assert.equal(hasExplicitAuth({ ANTHROPIC_AUTH_TOKEN: "tok" }), true);
  assert.equal(hasExplicitAuth({ CLAUDE_CODE_USE_BEDROCK: "1" }), true);
  assert.equal(hasExplicitAuth({ CLAUDE_CODE_USE_BEDROCK: "0" }), false);
  assert.equal(hasExplicitAuth({ CLAUDE_CODE_USE_VERTEX: "true" }), true);
  assert.equal(hasExplicitAuth({ CLAUDE_CODE_USE_VERTEX: "false" }), false);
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

test("planPluginSetup: a #<ref>-pinned marketplace URL passes through verbatim (reproducible install)", () => {
  // Claude Code pins a marketplace to a tag/commit via `#<ref>` on a full git URL;
  // Metabench passes the source through untouched. This is how the built-in
  // claude-code-omc harness locks oh-my-claudecode to the v4.15.1 tag.
  const pinned = "https://github.com/Yeachan-Heo/oh-my-claudecode.git#v4.15.1";
  const cmds = planPluginSetup({ marketplaces: [pinned], install: ["oh-my-claudecode@omc"] });
  assert.deepEqual(
    cmds.map((c) => c.args),
    [
      ["plugin", "marketplace", "add", pinned, "--scope", "user"],
      ["plugin", "install", "oh-my-claudecode@omc", "--scope", "user"],
    ],
  );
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
    skills: [{ name: "probe", source: "/abs/skills/probe" }],
  });
  assert.equal(prov.config_dir, "/tmp/iso");
  assert.deepEqual(prov.skills, [{ name: "probe", source: "/abs/skills/probe" }]);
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
    skills: [],
  });
  assert.deepEqual(empty.installed, []);
  assert.deepEqual(empty.marketplaces, []);
  assert.deepEqual(empty.skills, []);
});

test("registry: claude-code-ruflo is registered as a distinct named harness", () => {
  assert.ok(listAdapters().includes("claude-code-ruflo"));
  const ruflo = getAdapter("claude-code-ruflo");
  assert.equal(ruflo.name, "claude-code-ruflo");
  // Bare claude-code keeps its identity (no plugin work, no name override).
  assert.equal(getAdapter("claude-code").name, "claude-code");
});

test("registry: claude-code extra args are configurable via env", () => {
  const prior = process.env.METABENCH_CLAUDE_EXTRA_ARGS;
  try {
    process.env.METABENCH_CLAUDE_EXTRA_ARGS = JSON.stringify([
      "--disallowedTools",
      "WebSearch,WebFetch",
    ]);
    const adapter = getAdapter("claude-code") as unknown as { opts: { extraArgs?: string[] } };
    // The built-in claude-code profile pins --effort max; env args append after it.
    assert.deepEqual(adapter.opts.extraArgs, ["--effort", "max", "--disallowedTools", "WebSearch,WebFetch"]);
  } finally {
    if (prior === undefined) delete process.env.METABENCH_CLAUDE_EXTRA_ARGS;
    else process.env.METABENCH_CLAUDE_EXTRA_ARGS = prior;
  }
});
