import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildPluginProvenance,
  hasExplicitAuth,
  hasPluginWork,
  parseSkillsEnv,
  planPluginSetup,
  planSkillInstalls,
  type ClaudeCodePluginSpec,
} from "../adapters/claude-code-plugins.js";
import { marketplaceProvenance } from "../adapters/extension-provenance.js";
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
  // Bedrock/Vertex credentials reach the container only through a profile's
  // authEnv, so an undeclared flag must not suppress the file-backed login copy.
  assert.equal(hasExplicitAuth({ CLAUDE_CODE_USE_BEDROCK: "1" }), false);
  assert.equal(hasExplicitAuth({ CLAUDE_CODE_USE_VERTEX: "true" }), false);
  assert.equal(hasExplicitAuth({ CLAUDE_CODE_USE_BEDROCK: "1" }, ["CLAUDE_CODE_USE_BEDROCK"]), true);
  assert.equal(hasExplicitAuth({ CLAUDE_CODE_USE_VERTEX: "false" }, ["CLAUDE_CODE_USE_VERTEX"]), false);
});

test("planPluginSetup: marketplaces, then installs, then MCP — all user scope", () => {
  const cmds = planPluginSetup(RUFLO);
  assert.deepEqual(cmds.map((cmd) => cmd.label), ["marketplace add 1", "plugin install 1", "mcp add ruflo"]);
  assert.ok(!cmds.some((cmd) => cmd.label.includes("ruvnet/ruflo") || cmd.label.includes("ruflo-core@ruflo")));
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
  // claude-code-omc harness pins oh-my-claudecode (currently v5.2.0) — the tag
  // here is illustrative, so bumping the profile must not require editing it.
  const pinned = "https://github.com/Yeachan-Heo/oh-my-claudecode.git#v5.2.0";
  const cmds = planPluginSetup({ marketplaces: [pinned], install: ["oh-my-claudecode@omc"] });
  assert.deepEqual(
    cmds.map((c) => c.args),
    [
      ["plugin", "marketplace", "add", pinned, "--scope", "user"],
      ["plugin", "install", "oh-my-claudecode@omc", "--scope", "user"],
    ],
  );
});

test("planPluginSetup: stdio MCP stores environment references without literal secrets in argv", () => {
  const cmds = planPluginSetup({
    mcpServers: [{ name: "svc", command: "node", args: ["server.js"], env: { API_KEY: "SERVICE_API_KEY" } }],
  });
  assert.deepEqual(cmds[0]!.args, [
    "mcp",
    "add",
    "svc",
    "-e",
    "API_KEY=${SERVICE_API_KEY}",
    "--scope",
    "user",
    "--",
    "node",
    "server.js",
  ]);
  assert.equal(cmds[0]!.args.join(" ").includes("fake-secret"), false);
  assert.throws(
    () => planPluginSetup({ mcpServers: [{ name: "svc", command: "node", env: { API_KEY: "fake-secret" } }] }),
    (error: unknown) => {
      assert.match((error as Error).message, /environment-variable names/);
      assert.equal((error as Error).message.includes("fake-secret"), false);
      return true;
    },
  );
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
      { name: "local", repo: "/harness-config/.metabench-setup/marketplace-3" },
      { name: "auth", url: "https://user:fake-secret@example.test/repo?token=fake-secret#v1" },
    ]),
    mcpServerNames: ["ruflo"],
    skills: [{ name: "probe", content_sha256: "a".repeat(64) }],
    marketplaces: [
      { source: "ruvnet/ruflo" },
      { source: "https://x/y" },
      { source: "local-market", content_sha256: "b".repeat(64) },
    ],
  });
  assert.equal(prov.schema, "metabench/harness-extensions/v2");
  assert.equal("config_dir" in prov, false);
  assert.equal("config" in prov, false);
  assert.deepEqual(prov.skills, [{ name: "probe", content_sha256: "a".repeat(64) }]);
  assert.deepEqual(prov.installed, [
    { id: "ruflo-core@ruflo", version: "1.2.3", enabled: true },
    { id: "fallback-id", version: "0.1.0" },
  ]);
  assert.deepEqual(prov.marketplaces, [
    { name: "ruflo", source: "ruvnet/ruflo" },
    { source: "https://x/y" },
    { name: "local", source: "local-market", content_sha256: "b".repeat(64) },
    { name: "auth", source: "https://example.test/repo#v1" },
  ]);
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

test("marketplace provenance distinguishes staged local content without retaining host paths", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-provenance-"));
  try {
    const first = join(root, "first", "marketplace");
    const second = join(root, "second", "marketplace");
    await mkdir(first, { recursive: true });
    await mkdir(second, { recursive: true });
    await writeFile(join(first, "plugin.json"), '{"version":1}\n');
    await writeFile(join(second, "plugin.json"), '{"version":2}\n');

    const provenance = await marketplaceProvenance([first, second, "https://user:secret@example.test/m?p=x"]);
    assert.deepEqual(provenance.map((entry) => entry.source), [
      "marketplace",
      "marketplace",
      "https://example.test/m",
    ]);
    assert.match(provenance[0]!.content_sha256!, /^[0-9a-f]{64}$/);
    assert.notEqual(provenance[0]!.content_sha256, provenance[1]!.content_sha256);
    assert.equal(provenance[2]!.content_sha256, undefined);
    assert.equal(JSON.stringify(provenance).includes(root), false);
    assert.equal(JSON.stringify(provenance).includes("secret"), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("registry: the unpinned claude-code-ruflo harness is not registered", () => {
  assert.equal(listAdapters().includes("claude-code-ruflo"), false);
  assert.throws(() => getAdapter("claude-code-ruflo"), /Unknown harness "claude-code-ruflo"/);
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
