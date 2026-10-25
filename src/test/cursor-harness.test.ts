import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { customDockerfileLayersOnBaseImage } from "../adapters/harness-images.js";

const repoRoot = resolve(fileURLToPath(new URL(".", import.meta.url)), "..", "..");
const wrapper = join(repoRoot, "harnesses", "cursor", "run.mjs");

function runWrapper(
  binDir: string,
  env: Record<string, string>,
): Promise<{ code: number; out: string }> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [wrapper], {
      env: {
        ...process.env,
        ...env,
        PATH: `${binDir}${process.env.PATH ? `:${process.env.PATH}` : ""}`,
      },
    });
    let out = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      out += chunk;
    });
    child.on("error", rejectRun);
    child.on("close", (code) => resolveRun({ code: code ?? 1, out }));
    child.stdin.end("solve the task\n");
  });
}

test("cursor profile Dockerfile layers onto the benchmark image", async () => {
  const profile = JSON.parse(await readFile(join(repoRoot, "harnesses", "cursor", "harness.json"), "utf8")) as { effort?: string; version?: string };
  assert.equal(profile.effort, "not_applicable");
  const dockerfile = await readFile(join(repoRoot, "harnesses", "cursor", "Dockerfile"), "utf8");
  assert.equal(customDockerfileLayersOnBaseImage(dockerfile), true);
  assert.match(dockerfile, /CLI_VERSION/);
  assert.ok(profile.version && dockerfile.includes(`ARG CLI_VERSION=${profile.version}`), "Dockerfile default must match the harness.json pin");
  assert.doesNotMatch(dockerfile, /\bpython3?\b/);
});

test("cursor wrapper prints the assistant result and records token usage", async () => {
  const dir = await mkdtemp(join(tmpdir(), "metabench-cursor-"));
  const runJson = join(dir, "run.json");
  await writeFile(
    join(dir, "cursor-agent"),
    [
      "#!/bin/sh",
      "cat >/dev/null",
      'printf %s "$CURSOR_AGENT_STDOUT"',
      'exit "$CURSOR_AGENT_CODE"',
      "",
    ].join("\n"),
    "utf8",
  );
  await chmod(join(dir, "cursor-agent"), 0o755);
  const payload = {
    type: "result",
    subtype: "success",
    result: "```json\n{\"success\": true, \"outputs\": [\"answer.txt\"]}\n```\n",
    usage: { inputTokens: 10, outputTokens: 4, cacheReadTokens: 2, cacheWriteTokens: 1 },
  };
  try {
    const result = await runWrapper(dir, {
      CURSOR_API_KEY: "key_abcdefghijklmnop",
      METABENCH_HARNESS_MODEL: "grok-4.7-xhigh",
      METABENCH_RUN: runJson,
      CURSOR_AGENT_STDOUT: JSON.stringify(payload),
      CURSOR_AGENT_CODE: "0",
    });
    assert.equal(result.code, 0);
    assert.match(result.out, /"success": true/);
    assert.match(result.out, /answer\.txt/);
    const metrics = JSON.parse(await readFile(runJson, "utf8")) as {
      tokens_in: number;
      tokens_out: number;
      cache_read_tokens: number;
      cache_creation_tokens: number;
      cost_usd?: number;
      models: Array<{ model: string }>;
    };
    assert.equal(metrics.tokens_in, 10);
    assert.equal(metrics.tokens_out, 4);
    assert.equal(metrics.cache_read_tokens, 2);
    assert.equal(metrics.cache_creation_tokens, 1);
    assert.equal(metrics.cost_usd, undefined);
    assert.equal(metrics.models[0]?.model, "grok-4.7-xhigh");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("cursor wrapper skips usage when the CLI omits it and drops an agent-planted run.json", async () => {
  const dir = await mkdtemp(join(tmpdir(), "metabench-cursor-nousage-"));
  const runJson = join(dir, "run.json");
  await writeFile(
    join(dir, "cursor-agent"),
    "#!/bin/sh\ncat >/dev/null\nprintf '%s' '{\"type\":\"result\",\"result\":\"hello\"}'\n",
    "utf8",
  );
  await chmod(join(dir, "cursor-agent"), 0o755);
  // The agent can write the workspace, so a forged $0 cost file must not survive.
  await writeFile(runJson, JSON.stringify({ tokens_in: 1, tokens_out: 1, cost_usd: 0 }), "utf8");
  try {
    const result = await runWrapper(dir, { CURSOR_API_KEY: "key_abcdefghijklmnop", METABENCH_RUN: runJson });
    assert.equal(result.code, 0);
    assert.equal(result.out, "hello\n");
    await assert.rejects(readFile(runJson, "utf8"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("cursor wrapper fails fast when CURSOR_API_KEY is missing", async () => {
  const dir = await mkdtemp(join(tmpdir(), "metabench-cursor-noauth-"));
  const marker = join(dir, "launched");
  await writeFile(join(dir, "cursor-agent"), `#!/bin/sh\ntouch '${marker}'\n`, "utf8");
  await chmod(join(dir, "cursor-agent"), 0o755);
  try {
    const result = await runWrapper(dir, { CURSOR_API_KEY: "" });
    assert.equal(result.code, 1);
    await assert.rejects(readFile(marker, "utf8"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("cursor wrapper stages response.json into METABENCH_SESSIONS_DIR and drops planted files", async () => {
  const dir = await mkdtemp(join(tmpdir(), "metabench-cursor-sess-"));
  const runJson = join(dir, "run.json");
  const sessionsDir = join(dir, "sessions");
  await writeFile(
    join(dir, "cursor-agent"),
    "#!/bin/sh\ncat >/dev/null\nprintf '%s' '{\"type\":\"result\",\"result\":\"done\",\"session_id\":\"s1\"}'\n",
    "utf8",
  );
  await chmod(join(dir, "cursor-agent"), 0o755);
  await writeFile(sessionsDir, "planted-file\n", "utf8");
  try {
    const result = await runWrapper(dir, {
      CURSOR_API_KEY: "key_abcdefghijklmnop",
      METABENCH_RUN: runJson,
      METABENCH_SESSIONS_DIR: sessionsDir,
    });
    assert.equal(result.code, 0);
    assert.equal(result.out, "done\n");
    const response = JSON.parse(await readFile(join(sessionsDir, "response.json"), "utf8")) as { session_id?: string };
    assert.equal(response.session_id, "s1");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
