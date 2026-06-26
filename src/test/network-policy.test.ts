import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findInstruction, loadManifest, resolveNetworkPolicy } from "../benchmarks/manifest.js";
import {
  buildAllowlist,
  defaultAllowFor,
  MODEL_API_HOSTS,
  PACKAGE_REGISTRY_HOSTS,
} from "../runner/network-allowlist.js";

function makeInstruction(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "swift",
    language: "swift",
    workspace_template: "workspace",
    expectedOutputs: ["build.sh"],
    respond_command: "scripts/respond.sh",
    judge_command: "scripts/judge.sh",
    ...overrides,
  };
}
function makeManifest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: "metabench/benchmark/v1",
    suite: "examples",
    task: "demo",
    title: "Demo",
    prompt_file: "prompt.md",
    instructions: [makeInstruction()],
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

test("resolveNetworkPolicy defaults to open when neither level defines network", async () => {
  const { manifest } = await load(JSON.stringify(makeManifest()));
  const p = resolveNetworkPolicy(manifest, findInstruction(manifest));
  assert.deepEqual(p, { mode: "open", allow: [], deny: [], sandbox: false });
});

test("resolveNetworkPolicy carries the sandbox flag", async () => {
  const { manifest } = await load(
    JSON.stringify(makeManifest({ instructions: [makeInstruction({ network: { mode: "open", sandbox: true } })] })),
  );
  const p = resolveNetworkPolicy(manifest, findInstruction(manifest));
  assert.equal(p.sandbox, true);
  assert.equal(p.mode, "open");
});

test("resolveNetworkPolicy prefers instruction.network over manifest.network", async () => {
  const { manifest } = await load(
    JSON.stringify(
      makeManifest({
        network: { mode: "model-apis" },
        instructions: [
          makeInstruction({ id: "restricted", network: { mode: "none" } }),
          makeInstruction({ id: "inherits" }),
        ],
      }),
    ),
  );
  assert.equal(resolveNetworkPolicy(manifest, findInstruction(manifest, "restricted")).mode, "none");
  assert.equal(
    resolveNetworkPolicy(manifest, findInstruction(manifest, "inherits")).mode,
    "model-apis",
    "a instruction without network falls back to the manifest-level policy",
  );
});

test("resolveNetworkPolicy carries allow/deny lists through", async () => {
  const { manifest } = await load(
    JSON.stringify(
      makeManifest({
        instructions: [makeInstruction({ network: { mode: "model-apis", allow: ["x.test"], deny: ["api.openai.com"] } })],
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

test("buildAllowlist model-apis is the permissive superset (model + registries)", () => {
  const allow = buildAllowlist({ mode: "model-apis", allow: [], deny: [], sandbox: false }, "claude-code", {});
  for (const h of MODEL_API_HOSTS) assert.ok(allow.includes(h), `missing model host ${h}`);
  for (const h of PACKAGE_REGISTRY_HOSTS) assert.ok(allow.includes(h), `missing registry ${h}`);
});

test("buildAllowlist none allows only explicit hosts", () => {
  const allow = buildAllowlist({ mode: "none", allow: ["only.this.test"], deny: [], sandbox: false }, "codex", {});
  assert.deepEqual(allow, ["only.this.test"]);
});

test("buildAllowlist deny removes a host even from the model-apis baseline", () => {
  const allow = buildAllowlist({ mode: "model-apis", allow: [], deny: ["api.openai.com"], sandbox: false }, "codex", {});
  assert.ok(!allow.includes("api.openai.com"));
  assert.ok(allow.includes("api.anthropic.com"));
});

test("defaultAllowFor selects the right model host per codex auth mode", () => {
  assert.ok(defaultAllowFor("codex", { OPENAI_API_KEY: "x" }).includes("api.openai.com"));
  const chatgpt = defaultAllowFor("codex", { CODEX_ACCESS_TOKEN: "x" });
  assert.ok(chatgpt.includes("chatgpt.com"), "ChatGPT-plan token routes to chatgpt.com");
  assert.ok(!chatgpt.includes("api.openai.com"));
});

test("defaultAllowFor honors a custom ANTHROPIC_BASE_URL for claude", () => {
  const hosts = defaultAllowFor("claude-code", { ANTHROPIC_BASE_URL: "https://llm.internal:8443/v1" });
  assert.ok(hosts.includes("llm.internal"));
});

test("defaultAllowFor maps opencode provider keys to their hosts + catalog", () => {
  const hosts = defaultAllowFor("opencode", { OPENROUTER_API_KEY: "x" });
  assert.ok(hosts.includes("openrouter.ai"));
  assert.ok(hosts.includes("models.dev"));
});
