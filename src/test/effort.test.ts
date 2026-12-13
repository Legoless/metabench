import { test } from "node:test";
import assert from "node:assert/strict";
import { CodexAdapter } from "../adapters/codex.js";
import { CustomAdapter } from "../adapters/custom.js";
import { EchoAdapter } from "../adapters/echo.js";
import { getAdapter } from "../adapters/registry.js";
import { requireAdapterSettings } from "../adapters/effort.js";
import { runBenchmark } from "../runner/orchestrator.js";
import { smokeTestCustomHarness } from "../adapters/harness-smoke.js";

test("effort is explicit and validated before native or custom setup", () => {
  assert.throws(() => new CodexAdapter(), /Missing or invalid effort setting/);
  assert.throws(() => new CodexAdapter({ extraArgs: ["--enable", "ultracode"] }), /Missing or invalid effort setting/);
  assert.throws(() => new CustomAdapter({ name: "custom", command: ["unused"] }), /Missing or invalid effort setting/);
  const custom = new CustomAdapter({ name: "custom", command: ["unused"], effort: "not_applicable" });
  assert.deepEqual(requireAdapterSettings(custom), { effort: "not_applicable" });
  assert.deepEqual(requireAdapterSettings(new EchoAdapter()), { effort: "not_applicable" });
  assert.equal(new CodexAdapter({ extensions: { config: { model_reasoning_effort: "none" } } }).settings.effort, "none");
  assert.equal(new CodexAdapter({ extensions: { config: { model_reasoning_effort: "persistent" } } }).settings.effort, "persistent");
  assert.throws(() => new CodexAdapter({ extensions: { config: { model_reasoning_effort: "not_applicable" } } }), /Missing or invalid effort setting/);
});

test("adapter preflight resolves the supplied runtime environment without host fallback", () => {
  const previous = process.env.METABENCH_CODEX_CONFIG;
  process.env.METABENCH_CODEX_CONFIG = '{"model_reasoning_effort":"invalid-private-value"}';
  try {
    assert.equal(getAdapter("codex", { env: {} }).settings.effort, "ultra");
    assert.equal(getAdapter("codex", { env: { METABENCH_CODEX_CONFIG: '{"model_reasoning_effort":"high"}' } }).settings.effort, "high");
    assert.throws(() => getAdapter("codex", { env: { METABENCH_CODEX_CONFIG: '{"model_reasoning_effort":""}' } }), /Missing or invalid effort setting/);
  } finally {
    if (previous === undefined) delete process.env.METABENCH_CODEX_CONFIG;
    else process.env.METABENCH_CODEX_CONFIG = previous;
  }
});

test("the orchestrator rejects absent effort before benchmark or infrastructure work", async () => {
  const adapter = { name: "effortless", settings: undefined } as never;
  await assert.rejects(runBenchmark({ adapter, loaded: undefined } as never), /Missing or invalid effort setting/);
});

test("custom smoke rejects missing effort before Docker or a model launch", async () => {
  const profile = { manifest: { name: "effortless", type: "custom", command: ["unused"] } } as never;
  assert.deepEqual(await smokeTestCustomHarness(profile), {
    ok: false,
    detail: "Missing or invalid effort setting for the custom harness.",
  });
});
