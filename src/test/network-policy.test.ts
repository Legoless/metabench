import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { discoverBenchmarks } from "../benchmarks/discovery.js";
import { findInstruction, loadManifest, resolveNetworkPolicy } from "../benchmarks/manifest.js";
import { buildAllowlist, defaultAllowFor } from "../runner/network-allowlist.js";

function makeManifest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    suite: "examples",
    id: "demo",
    title: "Demo",
    language: "swift",
    output: { files: ["build.sh"] },
    judge: { command: "scripts/judge.sh" },
    ...overrides,
  };
}
async function load(raw: string) {
  const dir = await mkdtemp(join(tmpdir(), "metabench-net-"));
  const p = join(dir, "benchmark.json");
  await writeFile(p, raw, "utf8");
  await writeFile(join(dir, "prompt.md"), "# demo\n", "utf8");
  return loadManifest(p);
}

test("resolveNetworkPolicy defaults to model-apis when the manifest omits network", async () => {
  const { manifest } = await load(JSON.stringify(makeManifest()));
  const p = resolveNetworkPolicy(manifest, findInstruction(manifest));
  assert.deepEqual(p, { mode: "model-apis", allow: [], deny: [] });
});

test("every bundled benchmark explicitly declares restricted agent egress", async () => {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
  const benchmarks = await discoverBenchmarks(join(repoRoot, "benchmarks"));
  assert.ok(benchmarks.length > 0, "expected bundled benchmarks");

  for (const benchmark of benchmarks) {
    const raw = JSON.parse(await readFile(benchmark.manifestPath, "utf8")) as {
      network?: { mode?: unknown; allow?: unknown };
    };
    assert.ok(
      raw.network?.mode === "model-apis" || raw.network?.mode === "none",
      `${benchmark.suite}/${benchmark.task} must explicitly restrict agent egress`,
    );
    assert.deepEqual(
      raw.network.allow ?? [],
      [],
      `${benchmark.suite}/${benchmark.task} must not add unreviewed egress hosts`,
    );
  }
});

test("resolveNetworkPolicy carries allow/deny lists through", async () => {
  const { manifest } = await load(
    JSON.stringify(
      makeManifest({
        network: { mode: "model-apis", allow: ["x.test"], deny: ["api.openai.com"] },
      }),
    ),
  );
  const p = resolveNetworkPolicy(manifest, findInstruction(manifest));
  assert.deepEqual(p.allow, ["x.test"]);
  assert.deepEqual(p.deny, ["api.openai.com"]);
});

test("manifest rejects an unknown network mode", async () => {
  await assert.rejects(
    () => load(JSON.stringify(makeManifest({ network: { mode: "everything" } }))),
    /network/,
  );
});

test("manifest rejects misspelled network policy fields", async () => {
  await assert.rejects(
    () => load(JSON.stringify(makeManifest({ network: { mod: "model-apis" } }))),
    /network.*Unrecognized key/s,
  );
});

test("buildAllowlist model-apis uses harness API hosts and excludes package registries", () => {
  const allow = buildAllowlist({ mode: "model-apis", allow: [], deny: [] }, "codex", {});
  assert.deepEqual(allow, ["api.openai.com", "auth.openai.com", "chatgpt.com"]);
  assert.ok(!allow.includes("registry.npmjs.org"));
  assert.ok(!allow.includes("github.com"));
  assert.ok(!allow.includes("api.anthropic.com"));
});

test("buildAllowlist none allows only explicit hosts", () => {
  const allow = buildAllowlist({ mode: "none", allow: ["only.this.test"], deny: [] }, "codex", {});
  assert.deepEqual(allow, ["only.this.test"]);
});

test("buildAllowlist deny removes a host even from the model-apis baseline", () => {
  const allow = buildAllowlist({ mode: "model-apis", allow: [], deny: ["api.openai.com"] }, "codex", {});
  assert.ok(!allow.includes("api.openai.com"));
  assert.ok(allow.includes("chatgpt.com"));
});

test("defaultAllowFor gets codex model/auth hosts from harness config", () => {
  assert.ok(defaultAllowFor("codex", { OPENAI_API_KEY: "x" }).includes("api.openai.com"));
  const chatgpt = defaultAllowFor("codex", { CODEX_ACCESS_TOKEN: "x" });
  assert.ok(chatgpt.includes("chatgpt.com"), "ChatGPT-plan token routes to chatgpt.com");
  assert.ok(chatgpt.includes("auth.openai.com"));
});

test("defaultAllowFor gets Grok model/auth hosts", () => {
  const hosts = defaultAllowFor("grok", {});
  assert.ok(hosts.includes("api.x.ai"));
  assert.ok(hosts.includes("auth.x.ai"));
});

test("defaultAllowFor gets Muse Code model/auth hosts", () => {
  assert.deepEqual(defaultAllowFor("musecode", {}), ["api.meta.ai", "auth.meta.com"]);
  // A profile-less variant falls back to the musecode family defaults.
  assert.deepEqual(defaultAllowFor("musecode-unprofiled", {}), ["api.meta.ai", "auth.meta.com"]);
});

test("defaultAllowFor gets the Antigravity model, OAuth and eligibility hosts", () => {
  const hosts = [
    "daily-cloudcode-pa.googleapis.com",
    "oauth2.googleapis.com",
    "www.googleapis.com",
    "lh3.googleusercontent.com",
  ];
  assert.deepEqual(defaultAllowFor("antigravity", {}), hosts);
  // A profile-less variant falls back to the antigravity family defaults.
  assert.deepEqual(defaultAllowFor("antigravity-unprofiled", {}), hosts);
  // Telemetry, feature flags and the self-updater stay blocked.
  for (const host of ["play.googleapis.com", "antigravity-unleash.goog"]) {
    assert.ok(!defaultAllowFor("antigravity", {}).includes(host), host);
  }
});

test("defaultAllowFor gets only the Kimi env-model API host", () => {
  assert.deepEqual(defaultAllowFor("kimicode", {}), ["api.moonshot.cn"]);
  assert.deepEqual(
    defaultAllowFor("kimicode", { KIMI_MODEL_PROVIDER_TYPE: "openai" }),
    ["api.openai.com"],
  );
  assert.deepEqual(
    defaultAllowFor("kimicode", {
      KIMI_MODEL_NAME: "kimi-k3",
      KIMI_MODEL_API_KEY: "secret",
    }),
    ["api.moonshot.cn"],
  );
  assert.deepEqual(
    defaultAllowFor("kimicode", {
      KIMI_MODEL_NAME: "claude-sonnet",
      KIMI_MODEL_API_KEY: "secret",
      KIMI_MODEL_PROVIDER_TYPE: "anthropic",
    }),
    ["api.anthropic.com"],
  );
  assert.deepEqual(
    defaultAllowFor("kimicode", {
      KIMI_MODEL_BASE_URL: "https://models.kimi.internal/v1",
    }),
    ["models.kimi.internal"],
  );
});

test("defaultAllowFor honors a custom ANTHROPIC_BASE_URL for claude", () => {
  const hosts = defaultAllowFor("claude-code", { ANTHROPIC_BASE_URL: "https://llm.internal:8443/v1" });
  assert.ok(hosts.includes("llm.internal"));
});

test("defaultAllowFor maps opencode provider keys to their hosts + catalog", () => {
  const hosts = defaultAllowFor("opencode", { OPENROUTER_API_KEY: "x" });
  assert.ok(hosts.includes("openrouter.ai"));
  assert.ok(hosts.includes("models.opencode.ai"));
  assert.ok(hosts.includes("models.dev"));
});

test("defaultAllowFor uses the built-in opencode profile's declared egress hosts", () => {
  const expected = ["openrouter.ai", "models.opencode.ai", "models.dev", "registry.npmjs.org"];
  assert.deepEqual(defaultAllowFor("opencode", {}), expected);
  // Declared profile allowHosts win over provider env-key detection.
  assert.deepEqual(defaultAllowFor("opencode", { OPENAI_API_KEY: "x" }), expected);
});
