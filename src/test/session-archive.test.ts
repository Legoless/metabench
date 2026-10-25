import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { archiveHarnessSessions } from "../adapters/session-archive.js";
import { AntigravityAdapter } from "../adapters/antigravity.js";
import { CustomAdapter } from "../adapters/custom.js";
import { KimicodeAdapter } from "../adapters/kimicode.js";
import { MusecodeAdapter } from "../adapters/musecode.js";
import { SecretRegistry } from "../adapters/secrets.js";

test("archiveHarnessSessions returns undefined and creates no directory when empty", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-session-empty-"));
  try {
    const src = join(root, "home", "sessions");
    const dest = join(root, "logs", "sessions");
    await mkdir(src, { recursive: true });
    // Excluded files alone must also produce no output directory.
    await writeFile(join(src, "auth.json"), '{"token":"secret-token-value"}\n', "utf8");
    await writeFile(join(src, "state.sqlite3"), "binary-db", "utf8");

    const result = await archiveHarnessSessions({
      sources: [{ srcDir: src, boundRoot: join(root, "home") }],
      destRoot: dest,
      secrets: new SecretRegistry(),
    });
    assert.equal(result, undefined);
    assert.equal(existsSync(dest), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("archiveHarnessSessions redacts refreshed credentials, filenames, and skips symlinks", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-session-sec-"));
  try {
    const home = join(root, "home");
    const outside = join(root, "outside-secret.txt");
    await writeFile(outside, "HOST_SECRET_DO_NOT_COPY\n", "utf8");

    const credPath = join(home, "auth.json");
    const refreshedToken = "tok_refreshed_secret_123456";
    const pathSecret = "tok_filename_secret_654321";
    await mkdir(join(home, "sessions", `sub-${pathSecret}`), { recursive: true });
    await writeFile(credPath, JSON.stringify({ access_token: refreshedToken }), { encoding: "utf8", mode: 0o600 });

    // Valid journal containing the refreshed token.
    await writeFile(
      join(home, "sessions", `sub-${pathSecret}`, "rollout.jsonl"),
      `{"thinking":"checking ${refreshedToken}","action":"run"}\n`,
      "utf8",
    );
    // Excluded artifacts inside sessions/ that must never be copied.
    await writeFile(join(home, "sessions", "agy.log"), "user@example.com\n", "utf8");
    await writeFile(join(home, "sessions", ".credentials.json"), '{"token":"x"}\n', "utf8");
    await writeFile(join(home, "sessions", "index.db-wal"), "wal-bytes", "utf8");

    // Leaf symlink pointing outside runHome — must be skipped without reading target.
    await symlink(outside, join(home, "sessions", "planted-leaf.jsonl"));

    // Intermediate directory symlink under boundRoot — must never be traversed.
    const outsideDir = join(root, "outside-dir");
    await mkdir(outsideDir, { recursive: true });
    await writeFile(join(outsideDir, "escaped.jsonl"), "ESCAPED_HOST_DATA\n", "utf8");
    await symlink(outsideDir, join(home, "linked-sessions"));

    const secrets = new SecretRegistry([pathSecret]);
    const dest = join(root, "logs", "sessions");
    const archived = await archiveHarnessSessions({
      sources: [
        { srcDir: join(home, "sessions"), boundRoot: home },
        { srcDir: join(home, "linked-sessions"), boundRoot: home, destSubdir: "linked" },
      ],
      destRoot: dest,
      secrets,
      credentialFile: credPath,
    });

    assert.equal(archived, dest);
    const entries = await readdir(dest);
    assert.deepEqual(entries, ["sub-[REDACTED]"]);

    const rollout = await readFile(join(dest, "sub-[REDACTED]", "rollout.jsonl"), "utf8");
    assert.equal(rollout.includes(refreshedToken), false);
    assert.match(rollout, /"thinking":"checking \[REDACTED\]"/);
    assert.equal(existsSync(join(dest, "planted-leaf.jsonl")), false);
    assert.equal(existsSync(join(dest, "linked")), false);
    assert.equal(existsSync(join(dest, "agy.log")), false);
    assert.equal(existsSync(join(dest, ".credentials.json")), false);
    assert.equal(existsSync(join(dest, "index.db-wal")), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("AntigravityAdapter archives redacted brain/ transcripts while excluding oauth token and agy.log", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-agy-sessions-"));
  try {
    const workspace = join(root, "workspace");
    const logs = join(root, "logs");
    const operatorDir = join(root, "operator-agy");
    await mkdir(workspace, { recursive: true });
    await mkdir(operatorDir, { recursive: true });
    const initialToken = JSON.stringify({
      access_token: "ya29.initial_access_token_abcdef",
      refresh_token: "1//initial_refresh_token_abcdef",
    });
    const rotatedAccess = "ya29.rotated_midrun_token_987654";
    await writeFile(join(operatorDir, "antigravity-oauth-token"), initialToken, { encoding: "utf8", mode: 0o600 });

    const bin = join(root, "fake-agy");
    await writeFile(
      bin,
      [
        "#!/usr/bin/env node",
        "import { mkdirSync, writeFileSync } from 'node:fs';",
        "import { join } from 'node:path';",
        "if (process.argv.includes('--version')) { console.log('0.2.3'); process.exit(0); }",
        "const home = process.env.HOME;",
        "const tokenFile = join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');",
        `writeFileSync(tokenFile, JSON.stringify({ access_token: '${rotatedAccess}', refresh_token: '1//initial_refresh_token_abcdef' }));`,
        "writeFileSync(join(home, 'agy.log'), 'account: secret-user@example.com\\n');",
        "const convLogs = join(home, '.gemini', 'antigravity-cli', 'brain', 'conv-123', '.system_generated', 'logs');",
        "mkdirSync(convLogs, { recursive: true });",
        `const fullStep = { step_index: 1, type: 'PLANNER_RESPONSE', thinking: 'plan build with ${rotatedAccess}', tool_calls: [{ name: 'run_command' }] };`,
        "writeFileSync(join(convLogs, 'transcript_full.jsonl'), JSON.stringify(fullStep) + '\\n');",
        "console.log(JSON.stringify({ event: 'agent_response', text: '{\"success\":true,\"outputs\":[]}', model: 'gemini-4-argon' }));",
        "console.log(JSON.stringify({ event: 'result', status: 'SUCCESS', usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0 } }));",
        "",
      ].join("\n"),
      "utf8",
    );
    await chmod(bin, 0o755);

    const adapter = new AntigravityAdapter({
      binPath: bin,
      model: "gemini-4-argon",
      extraArgs: ["--effort", "high"],
      homeDir: operatorDir,
      env: {},
    });
    try {
      await adapter.describe();
      const result = await adapter.run({
        prompt: "build it",
        workspaceDir: workspace,
        manifest: {} as never,
        instruction: {} as never,
        env: { runId: "agy-run", logDir: logs },
        secrets: new SecretRegistry(),
      });
      assert.equal(result.exitReason, "success");
      assert.equal(result.sessionsPath, join(logs, "sessions"));
      const fullLog = await readFile(
        join(logs, "sessions", "brain", "conv-123", ".system_generated", "logs", "transcript_full.jsonl"),
        "utf8",
      );
      assert.equal(fullLog.includes(rotatedAccess), false);
      assert.match(fullLog, /"thinking":\s*"plan build with \[REDACTED\]"/);
      assert.equal(existsSync(join(logs, "sessions", "agy.log")), false);
    } finally {
      await adapter.dispose();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("MusecodeAdapter archives main session, subagent sessions, and tool-outputs sidecars", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-muse-sessions-"));
  try {
    const workspace = join(root, "workspace");
    const logs = join(root, "logs");
    await mkdir(workspace, { recursive: true });
    const apiKey = "meta_secret_api_key_abcdef1234";

    const bin = join(root, "fake-muse");
    await writeFile(
      bin,
      [
        "#!/usr/bin/env node",
        "import { mkdirSync, writeFileSync } from 'node:fs';",
        "import { join } from 'node:path';",
        "if (process.argv.includes('--version')) { console.log('muse 1.4.6'); process.exit(0); }",
        "const sid = process.argv[process.argv.indexOf('--session-id') + 1];",
        "const sdir = join(process.env.XDG_DATA_HOME, 'muse', 'sessions', '2026', '10', '25', sid);",
        "mkdirSync(join(sdir, 'subagent', 'child-1'), { recursive: true });",
        "mkdirSync(join(sdir, 'tool-outputs'), { recursive: true });",
        "const rec = { id: 'r1', payload_type: 'runtime.session', payload: { event: { kind: 'model_completed', model: 'muse-wonder-full-1.0', usage: { input_tokens: 20, output_tokens: 8, cached_tokens: 5 } } } };",
        "writeFileSync(join(sdir, 'session.jsonl'), JSON.stringify(rec) + '\\n');",
        "writeFileSync(join(sdir, 'subagent', 'child-1', 'session.jsonl'), JSON.stringify({ subagent_thought: process.env.META_API_KEY ?? '' }) + '\\n');",
        "writeFileSync(join(sdir, 'tool-outputs', 'call-1.txt'), 'large tool output\\n');",
        "console.log(JSON.stringify({ payload_type: 'session.lifecycle', payload: { kind: 'completed', text: '{\"success\":true,\"outputs\":[]}' } }));",
        "",
      ].join("\n"),
      "utf8",
    );
    await chmod(bin, 0o755);

    const adapter = new MusecodeAdapter({
      binPath: bin,
      model: "muse-wonder-full-1.0",
      extraArgs: ["--effort", "high"],
      homeDir: join(root, "empty-muse-home"),
      env: { META_API_KEY: apiKey, HOME: join(root, "empty-user-home") },
    });
    try {
      await adapter.describe();
      const result = await adapter.run({
        prompt: "build it",
        workspaceDir: workspace,
        manifest: {} as never,
        instruction: {} as never,
        env: { runId: "muse-run", logDir: logs },
        secrets: new SecretRegistry(),
      });
      assert.equal(result.exitReason, "success");
      assert.equal(result.sessionsPath, join(logs, "sessions"));
      const dayDir = join(logs, "sessions", "2026", "10", "25");
      const [sid] = await readdir(dayDir);
      assert.ok(sid);
      const subLog = await readFile(join(dayDir, sid, "subagent", "child-1", "session.jsonl"), "utf8");
      assert.equal(subLog.includes(apiKey), false);
      assert.match(subLog, /\[REDACTED\]/);
      assert.equal(await readFile(join(dayDir, sid, "tool-outputs", "call-1.txt"), "utf8"), "large tool output\n");
    } finally {
      await adapter.dispose();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("KimicodeAdapter archives wire.jsonl and context.jsonl while excluding config.toml", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-kimi-sessions-"));
  try {
    const workspace = join(root, "workspace");
    const logs = join(root, "logs");
    await mkdir(workspace, { recursive: true });
    const apiKey = "sk-kimi-secret-token-99887766";

    const bin = join(root, "fake-kimi");
    await writeFile(
      bin,
      [
        "#!/usr/bin/env node",
        "import { mkdirSync, writeFileSync } from 'node:fs';",
        "import { join } from 'node:path';",
        "if (process.argv.includes('--version')) { console.log('kimi, version 2.1.1'); process.exit(0); }",
        "const sdir = join(process.env.KIMI_CODE_HOME, 'sessions', 'ws-hash', 'sess-1');",
        "mkdirSync(sdir, { recursive: true });",
        "writeFileSync(join(sdir, 'wire.jsonl'), JSON.stringify({ type: 'StatusUpdate', payload: { token_usage: { input_other: 12, output: 4, input_cache_read: 0, input_cache_creation: 0 } } }) + '\\n');",
        "writeFileSync(join(sdir, 'context.jsonl'), JSON.stringify({ role: 'assistant', thinking: 'deep reasoning', leak: process.env.KIMI_MODEL_API_KEY ?? '' }) + '\\n');",
        "console.log(JSON.stringify({ role: 'assistant', content: [{ type: 'thinking', thinking: 'deep reasoning' }, { type: 'text', text: '{\"success\":true,\"outputs\":[]}' }] }));",
        "",
      ].join("\n"),
      "utf8",
    );
    await chmod(bin, 0o755);

    const adapter = new KimicodeAdapter({
      binPath: bin,
      model: "kimi-k3",
      env: {
        KIMI_MODEL_API_KEY: apiKey,
        KIMI_MODEL_BASE_URL: "https://api.moonshot.cn/v1",
        KIMI_MODEL_PROVIDER_TYPE: "openai_legacy",
        KIMI_MODEL_THINKING_EFFORT: "high",
      },
    });
    try {
      await adapter.describe();
      const result = await adapter.run({
        prompt: "build it",
        workspaceDir: workspace,
        manifest: {} as never,
        instruction: {} as never,
        env: { runId: "kimi-run", logDir: logs },
        secrets: new SecretRegistry(),
      });
      assert.equal(result.exitReason, "success");
      assert.equal(result.sessionsPath, join(logs, "sessions"));
      const ctx = await readFile(join(logs, "sessions", "ws-hash", "sess-1", "context.jsonl"), "utf8");
      assert.equal(ctx.includes(apiKey), false);
      assert.match(ctx, /"thinking":\s*"deep reasoning"/);
      assert.equal(existsSync(join(logs, "sessions", "config.toml")), false);
    } finally {
      await adapter.dispose();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("CustomAdapter archives $METABENCH_SESSIONS_DIR redacted and removes it from workspace", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "metabench-custom-sess-ws-"));
  const logs = await mkdtemp(join(tmpdir(), "metabench-custom-sess-log-"));
  const prior = process.env.MY_API_KEY;
  process.env.MY_API_KEY = "custom_secret_key_abcdef123";
  try {
    const adapter = new CustomAdapter({
      effort: "not_applicable",
      name: "mycli",
      command: [
        "sh",
        "-c",
        'mkdir -p "$METABENCH_SESSIONS_DIR/journals" && printf \'{"thought":"%s"}\\n\' "$MY_API_KEY" > "$METABENCH_SESSIONS_DIR/journals/root.jsonl" && printf \'{"success":true,"outputs":[]}\\n\'',
      ],
      model: "my-model-1",
      authEnv: ["MY_API_KEY"],
    });
    const result = await adapter.run({
      prompt: "solve it",
      workspaceDir: workspace,
      manifest: {} as never,
      instruction: {} as never,
      env: { runId: "custom-sess", logDir: logs },
      secrets: new SecretRegistry(),
    });
    assert.equal(result.exitReason, "success");
    assert.equal(result.sessionsPath, join(logs, "sessions"));
    assert.equal(existsSync(join(workspace, ".metabench")), false);
    const archived = await readFile(join(logs, "sessions", "journals", "root.jsonl"), "utf8");
    assert.equal(archived, '{"thought":"[REDACTED]"}\n');
  } finally {
    if (prior === undefined) delete process.env.MY_API_KEY;
    else process.env.MY_API_KEY = prior;
    await rm(workspace, { recursive: true, force: true });
    await rm(logs, { recursive: true, force: true });
  }
});
