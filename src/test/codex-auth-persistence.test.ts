import { test } from "node:test";
import assert from "node:assert/strict";
import { access, chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodexAdapter } from "../adapters/codex.js";
import { SecretRegistry } from "../adapters/secrets.js";

const chatGPTAuth = (revision: string, account = "fixture-account") => ({
  auth_mode: "chatgpt",
  OPENAI_API_KEY: null,
  tokens: {
    access_token: `${revision}-access-token-fixture`,
    refresh_token: `${revision}-refresh-token-fixture`,
    account_id: account,
  },
});
const initialAuth = chatGPTAuth("initial");
const json = (value: unknown) => `${JSON.stringify(value)}\n`;

function fakeCodexScript({ exitCode = 0, hang = false }: { exitCode?: number; hang?: boolean } = {}) {
  return [
    "#!/bin/sh",
    'if [ "$1" = "login" ]; then printf "login must not run\\n" >&2; exit 1; fi',
    'if [ "$1" = "plugin" ]; then printf \'{"installed":[]}\\n\'; exit 0; fi',
    'cp "$CODEX_HOME/auth.json" "$PWD/auth-before.json"',
    'cp "$PWD/auth-next.json" "$CODEX_HOME/auth.json"',
    'chmod 600 "$CODEX_HOME/auth.json"',
    'printf \'%s\\n\' "$CODEX_HOME" "$OPENAI_API_KEY" "$CODEX_ACCESS_TOKEN" "END" > "$PWD/env.txt"',
    'if [ -f "$CODEX_HOME/operator-only.toml" ]; then printf \'copied\\n\' > "$PWD/config-state.txt"; else printf \'isolated\\n\' > "$PWD/config-state.txt"; fi',
    'printf \'run-local-settings\\n\' > "$CODEX_HOME/config.toml"',
    'mkdir -p "$CODEX_HOME/history"',
    'printf \'run-local-history\\n\' > "$CODEX_HOME/history/run.txt"',
    'mkdir -p "$CODEX_HOME/sessions/2026/10/13"',
    'printf \'%s\\n\' \'{"type":"session_meta","payload":{"id":"main","source":"exec"}}\' \'{"type":"turn_context","payload":{"turn_id":"turn-main","model":"gpt-6-astra"}}\' \'{"type":"token_usage_record","payload":{"thread_id":"main","turn_id":"turn-main","response_id":"response-main","usage":{"input_tokens":10,"output_tokens":3}}}\' > "$CODEX_HOME/sessions/2026/10/13/rollout-main.jsonl"',
    'prev=""',
    'for arg in "$@"; do',
    '  if [ "$prev" = "--output-last-message" ]; then printf \'{"success":true,"outputs":["answer.txt"]}\\n\' > "$arg"; fi',
    '  prev="$arg"',
    "done",
    'printf \'{"type":"turn.completed","usage":{"input_tokens":10,"output_tokens":3}}\\n\'',
    ...(hang ? ["exec sleep 30"] : [`exit ${exitCode}`]),
    "",
  ].join("\n");
}

async function fixture(action: (context: {
  root: string; home: string; workspace: string; bin: string;
  adapter: CodexAdapter; run: (label: string, timeout?: number) => ReturnType<CodexAdapter["run"]>;
}) => Promise<void>, persist = true) {
  const names = ["METABENCH_CODEX_PERSIST_AUTH", "METABENCH_CODEX_HOME", "OPENAI_API_KEY", "CODEX_ACCESS_TOKEN"] as const;
  const previous = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  const root = await mkdtemp(join(tmpdir(), "metabench-codex-persistence-test-"));
  const home = join(root, "operator");
  const workspace = join(root, "workspace");
  const bin = join(root, "fake-codex");
  await mkdir(home, { mode: 0o700 });
  await mkdir(workspace);
  await writeFile(join(home, "auth.json"), json(initialAuth), { mode: 0o600 });
  await writeFile(join(home, "operator-only.toml"), "operator settings\n");
  await writeFile(join(workspace, "auth-next.json"), json(chatGPTAuth("refreshed")));
  await writeFile(bin, fakeCodexScript(), { mode: 0o755 });
  if (persist) process.env.METABENCH_CODEX_PERSIST_AUTH = "1";
  else delete process.env.METABENCH_CODEX_PERSIST_AUTH;
  process.env.METABENCH_CODEX_HOME = home;
  process.env.OPENAI_API_KEY = "must-not-use-api-key-fixture";
  process.env.CODEX_ACCESS_TOKEN = "must-not-use-access-token-fixture";
  const adapter = new CodexAdapter({ binPath: bin, model: "gpt-6-astra", extensions: { config: { model_reasoning_effort: "ultra" } } });
  const run = async (label: string, agentTimeoutMs?: number) => {
    const logDir = join(root, label);
    await mkdir(logDir);
    return adapter.run({
      prompt: "fixture task", workspaceDir: workspace, manifest: {} as never, instruction: {} as never,
      env: { runId: "test", logDir, ...(agentTimeoutMs ? { agentTimeoutMs } : {}) }, secrets: new SecretRegistry(),
    });
  };
  try {
    await action({ root, home, workspace, bin, adapter, run });
  } finally {
    await adapter.dispose();
    for (const name of names) {
      if (previous[name] === undefined) delete process.env[name];
      else process.env[name] = previous[name];
    }
    await rm(root, { recursive: true, force: true });
  }
}

test("Codex opt-in persists refreshed ChatGPT auth only and seeds the next repeat and model", async () => {
  await fixture(async ({ root, home, workspace, bin, adapter, run }) => {
    await adapter.describe();
    assert.equal((await run("first")).exitReason, "success");
    assert.equal(await readFile(join(workspace, "auth-before.json"), "utf8"), json(initialAuth));
    assert.equal(await readFile(join(home, "auth.json"), "utf8"), json(chatGPTAuth("refreshed")));
    assert.equal((await stat(join(home, "auth.json"))).mode & 0o777, 0o600);
    assert.deepEqual((await readdir(home)).sort(), ["auth.json", "operator-only.toml"]);
    assert.equal(await readFile(join(home, "operator-only.toml"), "utf8"), "operator settings\n");
    assert.equal(await readFile(join(workspace, "config-state.txt"), "utf8"), "isolated\n");
    const env = (await readFile(join(workspace, "env.txt"), "utf8")).trimEnd().split("\n");
    assert.equal(env[1], "");
    assert.equal(env[2], "");
    await assert.rejects(() => access(env[0]!), /ENOENT/, "per-run home is removed after writeback");

    await writeFile(join(workspace, "auth-next.json"), json(chatGPTAuth("second")));
    await run("second");
    assert.equal(await readFile(join(workspace, "auth-before.json"), "utf8"), json(chatGPTAuth("refreshed")));
    assert.equal(await readFile(join(home, "auth.json"), "utf8"), json(chatGPTAuth("second")));
    await adapter.dispose();

    const nextModel = new CodexAdapter({ binPath: bin, model: "gpt-6.1-sol", extensions: { config: { model_reasoning_effort: "xhigh" } } });
    try {
      await nextModel.describe();
      const logDir = join(root, "next-model");
      await mkdir(logDir);
      const result = await nextModel.run({ prompt: "fixture task", workspaceDir: workspace,
        manifest: {} as never, instruction: {} as never, env: { runId: "test", logDir }, secrets: new SecretRegistry() });
      assert.equal(result.modelId, "gpt-6.1-sol");
      assert.equal(await readFile(join(workspace, "auth-before.json"), "utf8"), json(chatGPTAuth("second")));
    } finally {
      await nextModel.dispose();
    }
  });
});

test("Codex without opt-in leaves source and next-repeat auth unchanged", async () => {
  await fixture(async ({ home, workspace, adapter, run }) => {
    await adapter.describe();
    await run("first");
    assert.equal(await readFile(join(home, "auth.json"), "utf8"), json(initialAuth));
    await run("second");
    assert.equal(await readFile(join(workspace, "auth-before.json"), "utf8"), json(initialAuth));
    assert.equal(await readFile(join(home, "auth.json"), "utf8"), json(initialAuth));
  }, false);
});

test("Codex persistence requires an explicit private source and rejects API auth before login", async () => {
  await fixture(async ({ home, adapter }) => {
    delete process.env.METABENCH_CODEX_HOME;
    await assert.rejects(() => adapter.describe(), /requires an explicit METABENCH_CODEX_HOME/);
    await adapter.dispose();
    process.env.METABENCH_CODEX_HOME = home;
    await chmod(home, 0o755);
    await assert.rejects(() => adapter.describe(), /mode 0700/);
    await adapter.dispose();
    await chmod(home, 0o700);
    await chmod(join(home, "auth.json"), 0o644);
    await assert.rejects(() => adapter.describe(), /mode 0600/);
    await adapter.dispose();
    await chmod(join(home, "auth.json"), 0o600);
    await writeFile(join(home, "auth.json"), json({ auth_mode: "apikey", OPENAI_API_KEY: "api-key-fixture" }));
    await assert.rejects(() => adapter.describe(), /API auth is not allowed/);
    await adapter.dispose();
    await rm(join(home, "auth.json"));
    await assert.rejects(() => adapter.describe(), /ENOENT/, "missing file must never trigger API fallback");
  });
});

test("Codex persistence rejects a refreshed API login or different ChatGPT account", async () => {
  for (const auth of [{ auth_mode: "apikey", OPENAI_API_KEY: "refreshed-api-key-fixture" }, chatGPTAuth("other", "other-account")]) {
    await fixture(async ({ home, workspace, adapter, run }) => {
      await adapter.describe();
      await writeFile(join(workspace, "auth-next.json"), json(auth));
      await assert.rejects(() => run("first"), /harness launch cleanup failed/);
      assert.equal(await readFile(join(home, "auth.json"), "utf8"), json(initialAuth));
      await assert.rejects(() => run("retry"), /persistent ChatGPT auth writeback failed/);
    });
  }
});

test("Codex writeback failure is visible, removes the run home, and stops later repeats", async () => {
  await fixture(async ({ root, home, workspace, adapter, run }) => {
    await adapter.describe();
    const external = join(root, "external-auth.json");
    await writeFile(external, json(initialAuth), { mode: 0o600 });
    await rm(join(home, "auth.json"));
    await symlink(external, join(home, "auth.json"));
    await assert.rejects(() => run("first"), /harness launch cleanup failed/);
    assert.equal(await readFile(external, "utf8"), json(initialAuth), "symlink target is not overwritten");
    const runHome = (await readFile(join(workspace, "env.txt"), "utf8")).split("\n")[0]!;
    await assert.rejects(() => access(runHome), /ENOENT/);
    await assert.rejects(() => run("retry"), /persistent ChatGPT auth writeback failed/);
  });
});

test("Codex writeback does not overwrite a session rotated outside the serial runner", async () => {
  await fixture(async ({ home, adapter, run }) => {
    await adapter.describe();
    await writeFile(join(home, "auth.json"), json(chatGPTAuth("external-refresh")));
    await assert.rejects(() => run("first"), /harness launch cleanup failed/);
    assert.equal(await readFile(join(home, "auth.json"), "utf8"), json(chatGPTAuth("external-refresh")));
  });
});

test("Codex refresh writeback runs after agent errors and timeouts", async () => {
  for (const scenario of [{ exitCode: 1 }, { hang: true }]) {
    await fixture(async ({ home, bin, adapter, run }) => {
      await writeFile(bin, fakeCodexScript(scenario));
      await adapter.describe();
      // Leave enough time for the CLI to write its usage/auth checkpoint even
      // while the full test suite is starting many subprocesses concurrently.
      const result = await run("first", "hang" in scenario ? 5000 : undefined);
      assert.equal(result.exitReason, "agent_error");
      assert.equal(result.tokensIn, 10, "native capture and refresh writeback both finish before cleanup");
      assert.equal(result.tokensOut, 3);
      assert.equal(result.usageComplete, "hang" in scenario ? false : undefined);
      if ("hang" in scenario) assert.match(result.completionErrors?.[0] ?? "", /agent timed out after 5s/);
      assert.equal(await readFile(join(home, "auth.json"), "utf8"), json(chatGPTAuth("refreshed")));
    });
  }
});
