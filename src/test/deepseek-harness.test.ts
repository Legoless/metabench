import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { customDockerfileLayersOnBaseImage } from "../adapters/harness-images.js";
import { RunMetricsSchema } from "../results/schema.js";

const repoRoot = resolve(fileURLToPath(new URL(".", import.meta.url)), "..", "..");
const bundle = join(repoRoot, "harnesses", "deepseek");
const wrapper = join(bundle, "run.mjs");
const model = "openrouter/deepseek/deepseek-v4.1-flash";
const finalText = '{"success":true,"outputs":["answer.txt"]}';

interface FakeDshPlan {
  events?: unknown[];
  journals?: Array<{ path?: string; records?: unknown[]; raw?: string }>;
  code?: number;
  plantMetrics?: boolean;
  initialRunDirectory?: boolean;
  plantRunDirectory?: boolean;
}

interface DshCapture {
  args: string[];
  prompt: string;
  home: string;
  config: string;
  env: Record<string, string>;
}

function sessionRecords(
  id: string,
  usage: Record<string, unknown>,
  options: { model?: string; parentSession?: string } = {},
): unknown[] {
  const selectedModel = options.model ?? "deepseek/deepseek-v4.1-flash";
  const events = [
    { type: "request/header", data: { header: { config: { provider: "openrouter", model: selectedModel } } } },
    { type: "step/start", data: { turn: 0, step: 0 } },
    { type: "assistant/message", data: {
      turn: 0,
      step: 0,
      message: { source: { kind: "model", provider: "openrouter", model: selectedModel }, content: [] },
      stream: [],
      usage,
    } },
    { type: "step/end", data: { turn: 0, step: 0 } },
    { type: "turn/end", data: { turn: 0, reason: "completed" } },
  ];
  return [
    {
      type: "session", version: 4, id, createdAt: "2026-10-07T10:00:00.000Z", cwd: "/workspace",
      isSeeded: false, delegationDepth: options.parentSession ? 1 : 0,
      ...(options.parentSession ? { parentSession: options.parentSession, origin: "subagent" } : {}),
    },
    ...events.map((event, seq) => ({ seq, time: "2026-10-07T10:00:00.000Z", ...event })),
  ];
}

function renumberEvents(records: unknown[]): unknown[] {
  return records.map((record, index) => index === 0 ? record : {
    ...(record as Record<string, unknown>),
    seq: index - 1,
  });
}

async function withFakeDsh(
  plan: FakeDshPlan,
  verify: (run: {
    code: number;
    out: string;
    err: string;
    dir: string;
    runJson: string;
    capture: () => Promise<DshCapture>;
  }) => Promise<void>,
  env: Record<string, string> = {},
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "metabench-deepseek-test-"));
  const workspace = join(dir, "workspace");
  const runJson = join(workspace, "run.json");
  const capturePath = join(dir, "capture.json");
  await mkdir(workspace);
  await writeFile(join(dir, "dsh"), [
    "#!/usr/bin/env node",
    "import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';",
    "import { dirname, join } from 'node:path';",
    "const plan = JSON.parse(process.env.DEEPSEEK_TEST_PLAN);",
    "const home = process.env.DSH_HOME;",
    "const prompt = readFileSync(0, 'utf8');",
    "const capture = { args: process.argv.slice(2), prompt, home, config: readFileSync(join(home, 'cordis.patch.yml'), 'utf8'), env: { ...process.env } };",
    "writeFileSync(process.env.DEEPSEEK_TEST_CAPTURE, JSON.stringify(capture));",
    "for (const journal of plan.journals ?? []) {",
    "  const p = join(home, 'sessions', journal.path ?? 'parent.jsonl');",
    "  mkdirSync(dirname(p), { recursive: true });",
    "  writeFileSync(p, journal.raw ?? (journal.records ?? []).map((r) => JSON.stringify(r) + '\\n').join(''));",
    "}",
    "if (plan.plantMetrics) {",
    "  writeFileSync(process.env.METABENCH_RUN, JSON.stringify({ tokens_in: 1, tokens_out: 1, cost_usd: 0 }));",
    "}",
    "if (plan.plantRunDirectory) {",
    "  mkdirSync(process.env.METABENCH_RUN);",
    "  writeFileSync(join(process.env.METABENCH_RUN, 'forged.json'), JSON.stringify({ tokens_in: 1, tokens_out: 1, cost_usd: 0 }));",
    "}",
    "for (const event of plan.events ?? []) {",
    "  process.stdout.write(JSON.stringify(event) + '\\n');",
    "}",
    "process.exit(plan.code ?? 0);",
    "",
  ].join("\n"), "utf8");
  await chmod(join(dir, "dsh"), 0o755);
  // A previous or agent-authored reserved payload must not become trusted usage.
  if (plan.initialRunDirectory) {
    await mkdir(runJson);
    await writeFile(join(runJson, "forged.json"), JSON.stringify({ tokens_in: 1, tokens_out: 1, cost_usd: 0 }), "utf8");
  } else {
    await writeFile(runJson, JSON.stringify({ tokens_in: 1, tokens_out: 1, cost_usd: 0 }), "utf8");
  }
  try {
    const result = await new Promise<{ code: number; out: string; err: string }>((resolveRun, rejectRun) => {
      const child = spawn(process.execPath, [wrapper], {
        cwd: workspace,
        env: {
          ...process.env,
          OPENROUTER_API_KEY: "fake-openrouter-api-key",
          METABENCH_HARNESS_MODEL: model,
          METABENCH_RUN: runJson,
          DSH_HOME: join(dir, "host-dsh-home"),
          DEEPSEEK_TEST_PLAN: JSON.stringify(plan),
          DEEPSEEK_TEST_CAPTURE: capturePath,
          ...env,
          PATH: `${dir}${process.env.PATH ? `:${process.env.PATH}` : ""}`,
        },
      });
      let out = "";
      let err = "";
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => { out += chunk; });
      child.stderr.on("data", (chunk: string) => { err += chunk; });
      child.on("error", rejectRun);
      child.on("close", (code) => resolveRun({ code: code ?? 1, out, err }));
      child.stdin.end("solve the task\n");
    });
    await verify({
      ...result,
      dir,
      runJson,
      capture: async () => JSON.parse(await readFile(capturePath, "utf8")) as DshCapture,
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("DeepSeek profile layers a pinned dsh CLI onto the benchmark image", async () => {
  const profile = JSON.parse(await readFile(join(bundle, "harness.json"), "utf8")) as {
    effort?: string;
    model?: string;
    version?: string;
  };
  assert.equal(profile.effort, "max");
  assert.equal(profile.model, model);
  const dockerfile = await readFile(join(bundle, "Dockerfile"), "utf8");
  assert.equal(customDockerfileLayersOnBaseImage(dockerfile), true);
  assert.ok(profile.version, "the native dsh installation must be pinned");
  assert.ok(dockerfile.includes(`ARG CLI_VERSION=${profile.version}`), "Dockerfile default must match the profile version");
  assert.match(dockerfile, /metabench-deepseek/);
  assert.doesNotMatch(dockerfile, /\bpython3?\b/);
});

test("DeepSeek wrapper prints only the final assistant result", async () => {
  await withFakeDsh({ events: [
    { type: "text", text: "intermediate text" },
    { type: "tool_result", result: '{"success":false,"outputs":[]}' },
    { type: "final", text: finalText },
  ] }, async (run) => {
    assert.equal(run.code, 0, run.err);
    assert.equal(run.out, `${finalText}\n`);
    const capture = await run.capture();
    assert.deepEqual(capture.args, ["--profile", "headless", "--json"]);
    assert.equal(capture.prompt, "solve the task\n");
    assert.notEqual(capture.home, join(run.dir, "host-dsh-home"));
    assert.equal(capture.home.startsWith(join(run.dir, "workspace")), false, "the isolated home must stay outside the agent's output tree");
    await assert.rejects(readFile(join(capture.home, "cordis.patch.yml"), "utf8"), /ENOENT/);
  });
});

test("DeepSeek wrapper requires explicit OpenRouter API auth before launching dsh", async () => {
  await withFakeDsh({ events: [{ type: "final", text: finalText }] }, async (run) => {
    assert.equal(run.code, 1);
    assert.match(run.err, /OPENROUTER_API_KEY/);
    await assert.rejects(run.capture(), /ENOENT/);
    await assert.rejects(readFile(run.runJson, "utf8"), /ENOENT/);
  }, { OPENROUTER_API_KEY: "" });
});

test("DeepSeek wrapper applies the model override and maximum reasoning in an isolated config", async () => {
  await withFakeDsh({ events: [{ type: "final", text: finalText }] }, async (run) => {
    assert.equal(run.code, 0, run.err);
    const capture = await run.capture();
    const patch = JSON.parse(capture.config) as Array<{ id: string; config?: unknown; disabled?: boolean }>;
    assert.deepEqual(patch.find((row) => row.id === "agent-default-model")?.config, {
      provider: "openrouter", model: "z-ai/glm-5.3-flash", reasoningEffort: "max",
    });
    assert.deepEqual(patch.find((row) => row.id === "llm-pi-ai")?.config, {
      providers: { openrouter: {
        apiKeyEnv: "OPENROUTER_API_KEY",
        api: "openai-completions",
        baseURL: "https://openrouter.ai/api/v1",
        reasoning: "max",
        models: [{ id: "z-ai/glm-5.3-flash", reasoningEfforts: { off: null, max: "max" } }],
      } },
    });
    assert.deepEqual(patch.find((row) => row.id === "session-persistence-jsonl")?.config, {
      root: join(capture.home, "sessions"), compression: "none",
    });
    assert.equal(patch.find((row) => row.id === "session-title-llm")?.disabled, true);
    assert.equal(capture.env.DSH_PERMISSION_MODE, "danger-full-access");
    assert.equal(capture.env.DSH_TELEMETRY_DISABLED, "1");
    assert.equal(capture.config.includes("fake-openrouter-api-key"), false, "config references a credential env name without embedding the key");
  }, { METABENCH_HARNESS_MODEL: "openrouter/z-ai/glm-5.3-flash" });
});

test("DeepSeek wrapper rejects invalid model segments before launching dsh", async () => {
  for (const invalidModel of ["/foo", "openrouter//", "openrouter//foo", "openrouter/deepseek/", "openrouter/foo", "deepseek//flash"]) {
    await withFakeDsh({ events: [{ type: "final", text: finalText }] }, async (run) => {
      assert.equal(run.code, 1, invalidModel);
      assert.match(run.err, /model/i);
      await assert.rejects(run.capture(), /ENOENT/);
      await assert.rejects(readFile(run.runJson, "utf8"), /ENOENT/);
    }, { METABENCH_HARNESS_MODEL: invalidModel });
  }
});

test("DeepSeek wrapper marks missing journals incomplete and overwrites agent-planted usage", async () => {
  await withFakeDsh({
    events: [{ type: "final", text: finalText }],
    plantMetrics: true,
  }, async (run) => {
    assert.equal(run.code, 0, run.err);
    const metrics = RunMetricsSchema.parse(JSON.parse(await readFile(run.runJson, "utf8")));
    assert.equal(metrics.tokens_in, 0);
    assert.equal(metrics.tokens_out, 0);
    assert.equal(metrics.cost_usd, undefined, "an agent-planted genuine-zero cost must not survive");
    assert.equal(metrics.usage_complete, false);
  });
});

test("DeepSeek wrapper replaces agent-planted reserved directories with trusted usage", async () => {
  for (const initialRunDirectory of [false, true]) {
    await withFakeDsh({
      events: [{ type: "final", text: finalText }],
      initialRunDirectory,
      plantRunDirectory: true,
      journals: [{ records: sessionRecords("root", { inputTokens: 20, outputTokens: 2 }) }],
    }, async (run) => {
      assert.equal(run.code, 0, run.err);
      const metrics = RunMetricsSchema.parse(JSON.parse(await readFile(run.runJson, "utf8")));
      assert.equal(metrics.tokens_in, 20);
      assert.equal(metrics.tokens_out, 2);
      assert.equal(metrics.cost_usd, undefined);
      assert.notEqual(metrics.usage_complete, false);
    });
  }
});

test("DeepSeek wrapper counts parent and subagent journals with canonical per-model usage", async () => {
  await withFakeDsh({
    events: [
      { type: "status", phase: "step_end", usage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 30, cacheWriteTokens: 5 } },
      { type: "final", text: finalText },
    ],
    journals: [
      { path: "root.jsonl", records: sessionRecords("root", { inputTokens: 100, outputTokens: 10, cacheReadTokens: 30, cacheWriteTokens: 5 }) },
      { path: "children/child.jsonl", records: sessionRecords("child", { inputTokens: 40, outputTokens: 4, cacheReadTokens: 10, cacheWriteTokens: 2 }, {
        model: "moonshotai/kimi-k3", parentSession: "root",
      }) },
    ],
  }, async (run) => {
    assert.equal(run.code, 0, run.err);
    const metrics = RunMetricsSchema.parse(JSON.parse(await readFile(run.runJson, "utf8")));
    assert.equal(metrics.tokens_in, 140);
    assert.equal(metrics.tokens_out, 14);
    assert.equal(metrics.cache_read_tokens, 40);
    assert.equal(metrics.cache_creation_tokens, 7);
    assert.notEqual(metrics.usage_complete, false);
    assert.equal(metrics.cost_usd, undefined);
    assert.deepEqual(metrics.models?.slice().sort((a, b) => a.model.localeCompare(b.model)), [
      { model, tokens_in: 100, tokens_out: 10, cache_read_tokens: 30, cache_creation_tokens: 5 },
      { model: "openrouter/moonshotai/kimi-k3", tokens_in: 40, tokens_out: 4, cache_read_tokens: 10, cache_creation_tokens: 2 },
    ]);
  });
});

test("DeepSeek wrapper records partial safe diagnostics when journal usage is malformed", async () => {
  for (const usage of [
    { inputTokens: 50, outputTokens: -2, cacheReadTokens: {}, cacheWriteTokens: 0 },
    { inputTokens: 50 },
  ]) {
    await withFakeDsh({
      events: [{ type: "final", text: finalText }],
      journals: [{ records: sessionRecords("root", usage) }],
    }, async (run) => {
      assert.equal(run.code, 0, run.err);
      const metrics = RunMetricsSchema.parse(JSON.parse(await readFile(run.runJson, "utf8")));
      assert.equal(metrics.tokens_in, 50);
      assert.equal(metrics.tokens_out, 0);
      assert.equal(metrics.cache_read_tokens, 0);
      assert.equal(metrics.usage_complete, false);
      assert.equal(metrics.cost_usd, undefined);
    });
  }
});

test("DeepSeek wrapper uses parent stream counters only as incomplete diagnostics for unreadable journals", async () => {
  await withFakeDsh({
    events: [
      { type: "status", phase: "step_end", usage: { inputTokens: 60, outputTokens: 6, cacheReadTokens: 10 } },
      { type: "final", text: finalText },
    ],
    journals: [{ raw: "not JSON\n" }],
  }, async (run) => {
    assert.equal(run.code, 0, run.err);
    const metrics = RunMetricsSchema.parse(JSON.parse(await readFile(run.runJson, "utf8")));
    assert.equal(metrics.tokens_in, 60);
    assert.equal(metrics.tokens_out, 6);
    assert.equal(metrics.cache_read_tokens, 10);
    assert.equal(metrics.cache_creation_tokens, 0);
    assert.equal(metrics.usage_complete, false);
    assert.equal(metrics.cost_usd, undefined);
  });
});

test("DeepSeek wrapper includes billed failed attempts without duplicating the parent stream", async () => {
  const records = sessionRecords("root", { inputTokens: 20, outputTokens: 3 });
  records.splice(3, 0, {
    type: "assistant/attempt", time: "2026-10-07T10:00:00.000Z", data: {
      turn: 0,
      step: 0,
      stream: [{
        type: "chunk", time: "2026-10-07T10:00:00.000Z",
        chunk: { type: "usage", usage: { inputTokens: 12, outputTokens: 2, cacheReadTokens: 4 } },
      }],
    },
  });
  await withFakeDsh({
    events: [{ type: "final", text: finalText }],
    journals: [{ records: renumberEvents(records) }],
  }, async (run) => {
    assert.equal(run.code, 0, run.err);
    const metrics = RunMetricsSchema.parse(JSON.parse(await readFile(run.runJson, "utf8")));
    assert.equal(metrics.tokens_in, 32);
    assert.equal(metrics.tokens_out, 5);
    assert.equal(metrics.cache_read_tokens, 4);
    assert.notEqual(metrics.usage_complete, false);
  });
});

test("DeepSeek wrapper includes auxiliary compaction calls in total and per-model usage", async () => {
  const records = sessionRecords("root", { inputTokens: 20, outputTokens: 2 });
  records.splice(3, 0,
    { type: "compaction/start", time: "2026-10-07T10:00:00.000Z", data: { compactionId: "compact-1" } },
    { type: "compaction/summary", time: "2026-10-07T10:00:00.000Z", data: {
      compactionId: "compact-1", provider: "openrouter", model: "z-ai/glm-5.3-flash", llmStreamCall: true,
      usage: { inputTokens: 35, outputTokens: 3, cacheReadTokens: 8 },
    } },
    { type: "compaction/end", time: "2026-10-07T10:00:00.000Z", data: { compactionId: "compact-1" } },
  );
  await withFakeDsh({
    events: [{ type: "final", text: finalText }],
    journals: [{ records: renumberEvents(records) }],
  }, async (run) => {
    assert.equal(run.code, 0, run.err);
    const metrics = RunMetricsSchema.parse(JSON.parse(await readFile(run.runJson, "utf8")));
    assert.equal(metrics.tokens_in, 55);
    assert.equal(metrics.tokens_out, 5);
    assert.equal(metrics.cache_read_tokens, 8);
    assert.notEqual(metrics.usage_complete, false);
    assert.deepEqual(metrics.models?.slice().sort((a, b) => a.model.localeCompare(b.model)), [
      { model, tokens_in: 20, tokens_out: 2, cache_read_tokens: 0, cache_creation_tokens: 0 },
      { model: "openrouter/z-ai/glm-5.3-flash", tokens_in: 35, tokens_out: 3, cache_read_tokens: 8, cache_creation_tokens: 0 },
    ]);
  });
});

test("DeepSeek wrapper marks interrupted compaction calls incomplete", async () => {
  for (const failedEnd of [false, true]) {
    const records = sessionRecords("root", { inputTokens: 20, outputTokens: 2 });
    records.push({ type: "compaction/start", time: "2026-10-07T10:00:00.000Z", data: { compactionId: "compact-1" } });
    if (failedEnd) records.push({
      type: "compaction/end", time: "2026-10-07T10:00:00.000Z", data: { compactionId: "compact-1", error: "provider failed" },
    });
    await withFakeDsh({
      events: [{ type: "final", text: finalText }],
      journals: [{ records: renumberEvents(records) }],
    }, async (run) => {
      assert.equal(run.code, 0, run.err);
      const metrics = RunMetricsSchema.parse(JSON.parse(await readFile(run.runJson, "utf8")));
      assert.equal(metrics.tokens_in, 20);
      assert.equal(metrics.tokens_out, 2);
      assert.equal(metrics.usage_complete, false);
    });
  }
});

test("DeepSeek wrapper counts only fresh fork events after the inherited seed marker", async () => {
  const parent = sessionRecords("root", { inputTokens: 100, outputTokens: 10 });
  const child = sessionRecords("fork", { inputTokens: 40, outputTokens: 4 }, { parentSession: "root" });
  const seeded = renumberEvents([
    { ...(child[0] as Record<string, unknown>), isSeeded: true },
    ...parent.slice(1),
    { type: "session/end-seed", time: "2026-10-07T10:00:00.000Z", data: { inherited: true } },
    ...child.slice(1),
  ]);
  await withFakeDsh({
    events: [{ type: "final", text: finalText }],
    journals: [{ path: "root.jsonl", records: parent }, { path: "fork.jsonl", records: seeded }],
  }, async (run) => {
    assert.equal(run.code, 0, run.err);
    const metrics = RunMetricsSchema.parse(JSON.parse(await readFile(run.runJson, "utf8")));
    assert.equal(metrics.tokens_in, 140);
    assert.equal(metrics.tokens_out, 14);
    assert.notEqual(metrics.usage_complete, false);
    assert.equal(metrics.models?.length, 1);
    assert.equal(metrics.models?.[0]?.tokens_in, 140);
  });
});

test("DeepSeek wrapper retains fresh usage preceding an explicit non-inherited seed marker", async () => {
  const parent = sessionRecords("root", { inputTokens: 100, outputTokens: 10 });
  const child = sessionRecords("fork", { inputTokens: 40, outputTokens: 4 }, { parentSession: "root" });
  const seeded = renumberEvents([
    { ...(child[0] as Record<string, unknown>), isSeeded: true },
    ...parent.slice(1),
    { type: "session/end-seed", time: "2026-10-07T10:00:00.000Z", data: { inherited: true } },
    ...child.slice(1),
    { type: "session/end-seed", time: "2026-10-07T10:00:00.000Z", data: { inherited: false } },
  ]);
  await withFakeDsh({
    events: [{ type: "final", text: finalText }],
    journals: [{ path: "root.jsonl", records: parent }, { path: "fork.jsonl", records: seeded }],
  }, async (run) => {
    assert.equal(run.code, 0, run.err);
    const metrics = RunMetricsSchema.parse(JSON.parse(await readFile(run.runJson, "utf8")));
    assert.equal(metrics.tokens_in, 140);
    assert.equal(metrics.tokens_out, 14);
    assert.notEqual(metrics.usage_complete, false);
  });
});

test("DeepSeek wrapper rejects truncated or sequence-gapped journals as complete usage", async () => {
  const valid = sessionRecords("root", { inputTokens: 20, outputTokens: 2 });
  for (const records of [valid.slice(0, -1), valid.filter((_row, index) => index !== 2)]) {
    await withFakeDsh({
      events: [{ type: "final", text: finalText }],
      journals: [{ records }],
    }, async (run) => {
      assert.equal(run.code, 0, run.err);
      const metrics = RunMetricsSchema.parse(JSON.parse(await readFile(run.runJson, "utf8")));
      assert.equal(metrics.usage_complete, false);
      assert.equal(metrics.cost_usd, undefined);
    });
  }
});

test("DeepSeek wrapper rejects ambiguous journal header and sequence metadata", async () => {
  const valid = sessionRecords("root", { inputTokens: 20, outputTokens: 2 });
  const missingSeedFlag = valid.map((row) => ({ ...(row as Record<string, unknown>) }));
  delete missingSeedFlag[0]!.isSeeded;
  const booleanSeq = valid.map((row) => ({ ...(row as Record<string, unknown>) }));
  booleanSeq[1]!.seq = false;
  const raw = valid.map((row) => JSON.stringify(row)).join("\n");
  const invalidJournals = [
    { records: missingSeedFlag },
    { records: booleanSeq },
    { raw: raw.replace('"seq":0', '"seq":0.0') },
    { raw: raw.replace('"version":4', '"version":4.0') },
  ];
  for (const journal of invalidJournals) {
    await withFakeDsh({
      events: [{ type: "final", text: finalText }],
      journals: [journal],
    }, async (run) => {
      assert.equal(run.code, 0, run.err);
      const metrics = RunMetricsSchema.parse(JSON.parse(await readFile(run.runJson, "utf8")));
      assert.equal(metrics.usage_complete, false);
    });
  }
});

test("DeepSeek wrapper requires every requested turn and subagent request to finish capture", async () => {
  const parent = sessionRecords("root", { inputTokens: 20, outputTokens: 2 });
  const nextTurn = sessionRecords("unused", { inputTokens: 40, outputTokens: 4 })
    .slice(1, -1)
    .map((row) => {
      const event = row as { data: Record<string, unknown> };
      return { ...event, data: { ...event.data, ...(Object.hasOwn(event.data, "turn") ? { turn: 1 } : {}) } };
    });
  await withFakeDsh({
    events: [{ type: "final", text: finalText }],
    journals: [{ records: renumberEvents([...parent, ...nextTurn]) }],
  }, async (run) => {
    assert.equal(run.code, 0, run.err);
    const metrics = RunMetricsSchema.parse(JSON.parse(await readFile(run.runJson, "utf8")));
    assert.equal(metrics.tokens_in, 60);
    assert.equal(metrics.tokens_out, 6);
    assert.equal(metrics.usage_complete, false, "an earlier turn/end cannot complete a later turn");
  });
  await withFakeDsh({
    events: [{ type: "final", text: finalText }],
    journals: [
      { path: "root.jsonl", records: parent },
      { path: "child.jsonl", records: sessionRecords("child", { inputTokens: 40, outputTokens: 4 }, { parentSession: "root" }).slice(0, 2) },
    ],
  }, async (run) => {
    assert.equal(run.code, 0, run.err);
    const metrics = RunMetricsSchema.parse(JSON.parse(await readFile(run.runJson, "utf8")));
    assert.equal(metrics.tokens_in, 20);
    assert.equal(metrics.tokens_out, 2);
    assert.equal(metrics.usage_complete, false, "a child request with no response makes the total partial");
  });
});

test("DeepSeek wrapper marks a referenced but missing subagent journal incomplete", async () => {
  const records = sessionRecords("root", { inputTokens: 20, outputTokens: 2 });
  records.push({
    type: "subagent/catalog", time: "2026-10-07T10:00:00.000Z", data: { childId: "missing-child" },
  });
  await withFakeDsh({
    events: [{ type: "final", text: finalText }],
    journals: [{ records: renumberEvents(records) }],
  }, async (run) => {
    assert.equal(run.code, 0, run.err);
    const metrics = RunMetricsSchema.parse(JSON.parse(await readFile(run.runJson, "utf8")));
    assert.equal(metrics.tokens_in, 20);
    assert.equal(metrics.tokens_out, 2);
    assert.equal(metrics.usage_complete, false);
  });
});

test("DeepSeek wrapper marks turns opened before model requests as incomplete capture", async () => {
  const parent = sessionRecords("root", { inputTokens: 20, outputTokens: 2 });
  const turnStart = { type: "turn/start", time: "2026-10-07T10:00:00.000Z", data: { turn: 1 } };
  const child = sessionRecords("child", { inputTokens: 40, outputTokens: 4 }, { parentSession: "root" });
  for (const journals of [
    [{ path: "root.jsonl", records: renumberEvents([...parent, turnStart]) }],
    [
      { path: "root.jsonl", records: parent },
      { path: "child.jsonl", records: renumberEvents([child[0], turnStart]) },
    ],
  ]) {
    await withFakeDsh({ events: [{ type: "final", text: finalText }], journals }, async (run) => {
      assert.equal(run.code, 0, run.err);
      const metrics = RunMetricsSchema.parse(JSON.parse(await readFile(run.runJson, "utf8")));
      assert.equal(metrics.tokens_in, 20);
      assert.equal(metrics.tokens_out, 2);
      assert.equal(metrics.usage_complete, false);
    });
  }
});

test("DeepSeek wrapper preserves dsh failure and does not treat tool output as a final message", async () => {
  await withFakeDsh({
    events: [{ type: "final", text: finalText }],
    code: 7,
    journals: [{ records: sessionRecords("root", { inputTokens: 20, outputTokens: 2 }) }],
  }, async (run) => {
    assert.equal(run.code, 7);
    const metrics = RunMetricsSchema.parse(JSON.parse(await readFile(run.runJson, "utf8")));
    assert.equal(metrics.usage_complete, false);
    assert.equal(metrics.tokens_in, 20);
    assert.equal(metrics.tokens_out, 2);
  });
  for (const events of [
    [{ type: "tool_result", result: finalText }],
    [{ type: "final", text: 42 }],
    [{ type: "final", text: "" }],
  ]) {
    await withFakeDsh({ events }, async (run) => {
      assert.equal(run.code, 1);
      assert.equal(run.out, "");
      assert.match(run.err, /final/i);
      const metrics = RunMetricsSchema.parse(JSON.parse(await readFile(run.runJson, "utf8")));
      assert.equal(metrics.usage_complete, false);
    });
  }
});

test("DeepSeek wrapper stages stream.ndjson and session journals into METABENCH_SESSIONS_DIR and drops planted files", async () => {
  const plantedParent = await mkdtemp(join(tmpdir(), "metabench-deepseek-sessions-"));
  const sessionsOut = join(plantedParent, "sessions");
  try {
    await mkdir(sessionsOut, { recursive: true });
    await writeFile(join(sessionsOut, "forged.jsonl"), "planted\n", "utf8");
    const records = sessionRecords("root", { inputTokens: 20, outputTokens: 2 });
    await withFakeDsh(
      {
        events: [{ type: "thinking", text: "analyzing" }, { type: "final", text: finalText }],
        journals: [{ path: "sub/root.jsonl", records }],
      },
      async (run) => {
        assert.equal(run.code, 0, run.err);
        await assert.rejects(readFile(join(sessionsOut, "forged.jsonl"), "utf8"));
        const stream = await readFile(join(sessionsOut, "stream.ndjson"), "utf8");
        assert.match(stream, /"thinking"/);
        const journal = await readFile(join(sessionsOut, "journals", "sub", "root.jsonl"), "utf8");
        assert.match(journal, /"assistant\/message"/);
      },
      { METABENCH_SESSIONS_DIR: sessionsOut },
    );
  } finally {
    await rm(plantedParent, { recursive: true, force: true });
  }
});
