import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { harnessImageKey } from "../adapters/harness-images.js";
import { getAdapter, listAdapters } from "../adapters/registry.js";
import {
  createUserHarnessProfile,
  listHarnessProfilesSync,
  listUserHarnessesSync,
  loadBuiltInHarnessSync,
  loadHarnessProfileSync,
  loadUserHarnessSync,
} from "../adapters/user-harness.js";
import { collectAuthEnv } from "../adapters/launch.js";
import { defaultAllowFor } from "../runner/network-allowlist.js";
import { main } from "../cli.js";

// Keep the developer's untracked repo-root .env out of CLI runs under test.
process.env.METABENCH_ENV_FILE = join(tmpdir(), `metabench-no-dotenv-${process.pid}`, ".env");

test("built-in harness profiles load from root harnesses by default", async () => {
  const names = listHarnessProfilesSync().map((p) => p.manifest.name);
  for (const name of ["antigravity", "codex", "claude-code", "cursor", "deepseek", "grok", "kimicode", "musecode"]) {
    assert.ok(names.includes(name), `expected built-in profile ${name}`);
  }

  const codex = loadHarnessProfileSync("codex");
  assert.ok(codex);
  assert.equal(codex.profileDir, join(process.cwd(), "harnesses", "codex"));
  assert.equal(harnessImageKey("codex"), "codex");
  assert.ok(defaultAllowFor("codex", {}).includes("api.openai.com"));

  const claude = loadHarnessProfileSync("claude-code");
  assert.ok(claude);
  assert.equal(claude.profileDir, join(process.cwd(), "harnesses", "claude-code"));
  assert.equal(harnessImageKey("claude-code"), "claude-code");
  assert.ok(defaultAllowFor("claude-code", {}).includes("api.anthropic.com"));

  const grok = loadHarnessProfileSync("grok");
  assert.ok(grok);
  assert.equal(grok.profileDir, join(process.cwd(), "harnesses", "grok"));
  assert.equal(harnessImageKey("grok"), "grok");
  assert.equal(grok.manifest.model, "grok-4.6");
  assert.ok(defaultAllowFor("grok", {}).includes("api.x.ai"));
  assert.ok(defaultAllowFor("grok", {}).includes("auth.x.ai"));

  const muse = loadHarnessProfileSync("musecode");
  assert.ok(muse);
  assert.equal(muse.profileDir, join(process.cwd(), "harnesses", "musecode"));
  assert.equal(harnessImageKey("musecode"), "musecode");
  assert.equal(muse.manifest.model, "muse-wonder-1.0");
  assert.equal(muse.manifest.version, "1.4.6-R6000.1");
  assert.deepEqual(defaultAllowFor("musecode", {}), ["api.meta.ai", "auth.meta.com"]);
  assert.deepEqual(getAdapter("musecode").settings, { effort: "high" });

  const agy = loadHarnessProfileSync("antigravity");
  assert.ok(agy);
  assert.equal(agy.profileDir, join(process.cwd(), "harnesses", "antigravity"));
  assert.equal(harnessImageKey("antigravity"), "antigravity");
  assert.equal(agy.manifest.model, "gemini-4-argon");
  assert.equal(agy.manifest.version, "1.5.11");
  assert.deepEqual(defaultAllowFor("antigravity", {}), ["daily-cloudcode-pa.googleapis.com", "oauth2.googleapis.com", "www.googleapis.com", "lh3.googleusercontent.com"]);
  // Constructs without any credential, as cloud preflight does.
  assert.deepEqual(getAdapter("antigravity", { env: {} }).settings, { effort: "high" });

  const cursor = loadBuiltInHarnessSync("cursor");
  assert.ok(cursor);
  assert.equal(cursor.profileDir, join(process.cwd(), "harnesses", "cursor"));
  assert.equal(cursor.manifest.type, "custom");
  assert.equal(cursor.manifest.model, "grok-4.7-xhigh");
  assert.equal(cursor.manifest.command?.[0], "/usr/local/bin/metabench-cursor");
  assert.ok(cursor.manifest.allowHosts?.includes("*.cursor.sh"));

  const deepseek = loadBuiltInHarnessSync("deepseek");
  assert.ok(deepseek);
  assert.equal(deepseek.profileDir, join(process.cwd(), "harnesses", "deepseek"));
  assert.equal(deepseek.manifest.type, "custom");
  assert.equal(deepseek.manifest.effort, "max");
  assert.equal(deepseek.manifest.command?.[0], "/usr/local/bin/metabench-deepseek");
  assert.ok(deepseek.manifest.allowHosts?.includes("openrouter.ai"));
  assert.ok(deepseek.manifest.authEnv?.includes("OPENROUTER_API_KEY"));
  assert.ok(listAdapters().includes("deepseek"));
  assert.equal(getAdapter("deepseek").name, "deepseek");
  assert.deepEqual(getAdapter("deepseek").settings, { effort: "max" });
  assert.deepEqual(defaultAllowFor("deepseek", {}), deepseek.manifest.allowHosts);

  const kimi = loadHarnessProfileSync("kimicode");
  assert.ok(kimi);
  assert.equal(kimi.profileDir, join(process.cwd(), "harnesses", "kimicode"));
  assert.equal(harnessImageKey("kimicode"), "kimicode");
  assert.equal(kimi.manifest.model, "kimi-k3");
  assert.equal(kimi.manifest.baseUrl, "https://api.moonshot.cn/v1");
  assert.equal(kimi.manifest.providerType, "openai");
  assert.deepEqual(defaultAllowFor("kimicode", {}), ["api.moonshot.cn"]);

  const opencode = loadBuiltInHarnessSync("opencode");
  assert.ok(opencode);
  assert.equal(opencode.manifest.model, "openrouter/moonshotai/kimi-k3");

  const adapter = getAdapter("codex") as unknown as {
    name: string;
    opts: {
      model?: string;
      extensions?: { config?: Record<string, string> };
    };
  };
  assert.equal(adapter.name, "codex");
  assert.equal(adapter.opts.model, "gpt-6-astra");
  assert.deepEqual(adapter.opts.extensions?.config, { model_reasoning_effort: "ultra" });

  const omc = getAdapter("claude-code-omc") as unknown as {
    opts: { plugins?: { marketplaces?: string[]; install?: string[] }; extraArgs?: string[] };
  };
  assert.deepEqual(omc.opts.plugins?.install, ["oh-my-claudecode@omc"]);
  assert.deepEqual(omc.opts.extraArgs, ["--effort", "max"]);
});

test("stock built-in harness profiles provide defaults while env still overrides", () => {
  const priorCodexModel = process.env.METABENCH_CODEX_MODEL;
  const priorCodexConfig = process.env.METABENCH_CODEX_CONFIG;
  const priorClaudeModel = process.env.METABENCH_CLAUDE_MODEL;
  const priorKimiModel = process.env.KIMI_MODEL_NAME;
  const priorGrokModel = process.env.METABENCH_GROK_MODEL;
  const priorMuseModel = process.env.METABENCH_MUSECODE_MODEL;
  const priorAgyModel = process.env.METABENCH_ANTIGRAVITY_MODEL;
  try {
    delete process.env.METABENCH_CODEX_MODEL;
    delete process.env.METABENCH_CODEX_CONFIG;
    delete process.env.METABENCH_CLAUDE_MODEL;
    delete process.env.KIMI_MODEL_NAME;
    delete process.env.METABENCH_GROK_MODEL;
    delete process.env.METABENCH_MUSECODE_MODEL;
    delete process.env.METABENCH_ANTIGRAVITY_MODEL;

    const codex = getAdapter("codex") as unknown as {
      opts: { model?: string; extensions?: { config?: Record<string, string> } };
    };
    assert.equal(codex.opts.model, "gpt-6-astra");
    assert.deepEqual(codex.opts.extensions?.config, { model_reasoning_effort: "ultra" });

    const claude = getAdapter("claude-code") as unknown as { opts: { model?: string; extraArgs?: string[] } };
    assert.equal(claude.opts.model, "claude-fable-5-1");
    assert.deepEqual(claude.opts.extraArgs, ["--effort", "max"]);

    const grok = getAdapter("grok") as unknown as { opts: { model?: string; extraArgs?: string[] } };
    assert.equal(grok.opts.model, "grok-4.6");
    assert.deepEqual(grok.opts.extraArgs, ["--effort", "high"]);

    const muse = getAdapter("musecode") as unknown as { opts: { model?: string; extraArgs?: string[] } };
    assert.equal(muse.opts.model, "muse-wonder-1.0");
    assert.deepEqual(muse.opts.extraArgs, ["--effort", "high", "--contributor-mode", "off"]);

    const agy = getAdapter("antigravity") as unknown as { opts: { model?: string; extraArgs?: string[] } };
    assert.equal(agy.opts.model, "gemini-4-argon");
    assert.deepEqual(agy.opts.extraArgs, ["--effort", "high"]);

    const kimi = getAdapter("kimicode") as unknown as {
      opts: { model?: string; baseUrl?: string; providerType?: string };
    };
    assert.equal(kimi.opts.model, "kimi-k3");
    assert.equal(kimi.opts.baseUrl, "https://api.moonshot.cn/v1");
    assert.equal(kimi.opts.providerType, "openai");

    process.env.KIMI_MODEL_NAME = "kimi-env-model";
    assert.equal(
      (getAdapter("kimicode") as unknown as { opts: { model?: string } }).opts.model,
      "kimi-env-model",
    );

    process.env.METABENCH_GROK_MODEL = "grok-env-model";
    assert.equal(
      (getAdapter("grok") as unknown as { opts: { model?: string } }).opts.model,
      "grok-env-model",
    );

    process.env.METABENCH_MUSECODE_MODEL = "muse-wonder-full-1.0";
    assert.equal(
      (getAdapter("musecode") as unknown as { opts: { model?: string } }).opts.model,
      "muse-wonder-full-1.0",
    );
    assert.equal(
      (getAdapter("musecode", { model: "muse-spark-1.3" }) as unknown as { opts: { model?: string } }).opts.model,
      "muse-spark-1.3",
    );

    process.env.METABENCH_ANTIGRAVITY_MODEL = "gemini-env-model";
    assert.equal(
      (getAdapter("antigravity") as unknown as { opts: { model?: string } }).opts.model,
      "gemini-env-model",
    );
    assert.equal(
      (getAdapter("antigravity", { model: "gemini-cli-model" }) as unknown as { opts: { model?: string } }).opts.model,
      "gemini-cli-model",
    );

    process.env.METABENCH_CODEX_MODEL = "codex-env-model";
    process.env.METABENCH_CODEX_CONFIG = JSON.stringify({
      model_reasoning_effort: "medium",
      sandbox_mode: "workspace-write",
    });
    process.env.METABENCH_CLAUDE_MODEL = "claude-env-model";

    const envCodex = getAdapter("codex") as unknown as {
      opts: { model?: string; extensions?: { config?: Record<string, string> } };
    };
    assert.equal(envCodex.opts.model, "codex-env-model");
    assert.deepEqual(envCodex.opts.extensions?.config, {
      model_reasoning_effort: "medium",
      sandbox_mode: "workspace-write",
    });
    assert.equal((getAdapter("claude-code") as unknown as { opts: { model?: string } }).opts.model, "claude-env-model");
    // Profile-backed bundles follow the same precedence: env beats harness.json.
    assert.equal((getAdapter("claude-code-omc") as unknown as { opts: { model?: string } }).opts.model, "claude-env-model");
    assert.equal(
      (getAdapter("claude-code-omc", { model: "cli-model" }) as unknown as { opts: { model?: string } }).opts.model,
      "cli-model",
    );
  } finally {
    if (priorCodexModel === undefined) delete process.env.METABENCH_CODEX_MODEL;
    else process.env.METABENCH_CODEX_MODEL = priorCodexModel;
    if (priorCodexConfig === undefined) delete process.env.METABENCH_CODEX_CONFIG;
    else process.env.METABENCH_CODEX_CONFIG = priorCodexConfig;
    if (priorClaudeModel === undefined) delete process.env.METABENCH_CLAUDE_MODEL;
    else process.env.METABENCH_CLAUDE_MODEL = priorClaudeModel;
    if (priorKimiModel === undefined) delete process.env.KIMI_MODEL_NAME;
    else process.env.KIMI_MODEL_NAME = priorKimiModel;
    if (priorGrokModel === undefined) delete process.env.METABENCH_GROK_MODEL;
    else process.env.METABENCH_GROK_MODEL = priorGrokModel;
    if (priorMuseModel === undefined) delete process.env.METABENCH_MUSECODE_MODEL;
    else process.env.METABENCH_MUSECODE_MODEL = priorMuseModel;
    if (priorAgyModel === undefined) delete process.env.METABENCH_ANTIGRAVITY_MODEL;
    else process.env.METABENCH_ANTIGRAVITY_MODEL = priorAgyModel;
  }
});

test("user harness profile: creates a codex profile and resolves as an adapter", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-user-harness-"));
  const marketplace = join(root, "marketplace");
  const skill = join(root, "skills", "probe");
  await mkdir(marketplace, { recursive: true });
  await mkdir(skill, { recursive: true });
  await writeFile(join(marketplace, "plugin.json"), "{}\n", "utf8");
  await writeFile(join(skill, "SKILL.md"), "---\nname: probe\n---\n", "utf8");

  const priorHome = process.env.METABENCH_HOME;
  process.env.METABENCH_HOME = join(root, "home");
  try {
    const profile = await createUserHarnessProfile({
      env: process.env,
      name: "nightly",
      type: "codex",
      model: "gpt-5.5",
      skills: [skill],
      marketplaces: [marketplace],
      plugins: ["reviewer@codex-plugins"],
      config: { model_reasoning_effort: "high", approval_policy: "never" },
    });

    assert.equal(profile.manifest.name, "nightly");
    assert.equal(profile.manifest.type, "codex");
    assert.deepEqual(profile.manifest.config, {
      model_reasoning_effort: "high",
      approval_policy: "never",
    });
    assert.equal(profile.manifest.marketplaces?.[0], "marketplaces/marketplace");
    assert.deepEqual(profile.manifest.plugins, ["reviewer@codex-plugins"]);
    assert.equal(profile.manifest.skills?.[0]?.source, skill);

    const loaded = loadUserHarnessSync("nightly");
    assert.equal(loaded?.manifestPath, profile.manifestPath);
    assert.ok(listAdapters().includes("nightly"));
    assert.equal(harnessImageKey("nightly"), "codex");
    assert.ok(defaultAllowFor("nightly", { CODEX_ACCESS_TOKEN: "tok" }).includes("chatgpt.com"));
    assert.ok(defaultAllowFor("nightly", {}).includes("api.openai.com"));
    assert.ok(defaultAllowFor("nightly", {}).includes("chatgpt.com"));

    const adapter = getAdapter("nightly") as unknown as {
      name: string;
      opts: {
        model?: string;
        extensions?: { skills?: { source: string }[]; marketplaces?: string[] };
      };
    };
    assert.equal(adapter.name, "nightly");
    assert.equal(adapter.opts.model, "gpt-5.5");
    assert.equal(adapter.opts.extensions?.marketplaces?.[0], join(profile.profileDir, "marketplaces", "marketplace"));
    assert.equal(adapter.opts.extensions?.skills?.[0]?.source, skill);
  } finally {
    if (priorHome === undefined) delete process.env.METABENCH_HOME;
    else process.env.METABENCH_HOME = priorHome;
    await rm(root, { recursive: true, force: true });
  }
});

test("user harness profile: rejects nested Codex config secrets before writing the profile", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-user-harness-config-secret-"));
  const literal = "Bearer user-harness-fake-secret";
  try {
    await assert.rejects(
      () => createUserHarnessProfile({
        env: { METABENCH_HOME: root },
        name: "nested-secret",
        type: "codex",
        config: {
          "mcp_servers.service.http_headers": { Authorization: literal },
        },
      }),
      (error: unknown) => {
        assert.match((error as Error).message, /secret-bearing/);
        assert.equal((error as Error).message.includes(literal), false);
        return true;
      },
    );
    await assert.rejects(
      () => stat(join(root, "harnesses", "nested-secret", "harness.json")),
      /ENOENT/,
    );

    const safe = await createUserHarnessProfile({
      env: { METABENCH_HOME: root },
      name: "nested-safe",
      type: "codex",
      config: {
        sandbox_workspace_write: { network_access: true, writable_roots: ["/tmp"] },
      },
    });
    assert.deepEqual(safe.manifest.config, {
      sandbox_workspace_write: '{"network_access":true,"writable_roots":["/tmp"]}',
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("user harness profiles use root settings for every CLI type", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-shared-extensions-"));
  const priorHome = process.env.METABENCH_HOME;
  process.env.METABENCH_HOME = root;
  try {
    const claude = await createUserHarnessProfile({
      name: "shared-claude",
      type: "claude-code",
      plugins: ["reviewer@marketplace"],
      extraArgs: ["--effort", "max", "--verbose"],
    });
    assert.deepEqual(claude.manifest.plugins, ["reviewer@marketplace"]);
    assert.deepEqual(claude.manifest.extraArgs, ["--effort", "max", "--verbose"]);
    assert.deepEqual(
      (getAdapter("shared-claude") as unknown as { opts: { plugins?: { install?: string[] } } }).opts.plugins?.install,
      ["reviewer@marketplace"],
    );

    const codex = await createUserHarnessProfile({
      name: "shared-codex",
      type: "codex",
      plugins: ["reviewer@marketplace"],
      config: { model_reasoning_effort: "high" },
    });
    assert.deepEqual(codex.manifest.plugins, ["reviewer@marketplace"]);
    assert.deepEqual(codex.manifest.config, { model_reasoning_effort: "high" });
    assert.deepEqual(
      (getAdapter("shared-codex") as unknown as { opts: { extensions?: { plugins?: string[] } } }).opts.extensions?.plugins,
      ["reviewer@marketplace"],
    );

    const opencodeConfig = { permission: "allow", provider: { openai: { models: { "gpt-5.5": { options: { reasoningEffort: "high" } } } } } };
    const opencode = await createUserHarnessProfile({
      name: "shared-opencode",
      type: "opencode",
      plugins: ["reviewer"],
      model: "openai/gpt-5.5",
      config: opencodeConfig,
      agent: "build",
    });
    assert.deepEqual(opencode.manifest.plugins, ["reviewer"]);
    assert.deepEqual(opencode.manifest.config, opencodeConfig);
    assert.equal(opencode.manifest.agent, "build");
    const opencodeSpec = (getAdapter("shared-opencode") as unknown as {
      opts: { spec?: { plugins?: string[]; config?: Record<string, unknown>; agent?: string } };
    }).opts.spec;
    assert.deepEqual(opencodeSpec?.plugins, ["reviewer"]);
    assert.deepEqual(opencodeSpec?.config, opencodeConfig);
    assert.equal(opencodeSpec?.agent, "build");
  } finally {
    if (priorHome === undefined) delete process.env.METABENCH_HOME;
    else process.env.METABENCH_HOME = priorHome;
    await rm(root, { recursive: true, force: true });
  }
});

test("kimicode profiles reject extension fields the adapter cannot apply", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-kimicode-profile-"));
  const env = { METABENCH_HOME: root };
  try {
    await assert.rejects(
      () => createUserHarnessProfile({
        env,
        name: "kimi-with-plugin",
        type: "kimicode",
        plugins: ["ignored-plugin"],
      }),
      /kimicode harness profiles do not support --plugin/,
    );

    const profileDir = join(root, "harnesses", "kimi-with-config");
    await mkdir(profileDir, { recursive: true });
    await writeFile(
      join(profileDir, "harness.json"),
      JSON.stringify({ name: "kimi-with-config", type: "kimicode", config: { ignored: true } }),
      "utf8",
    );
    assert.throws(
      () => loadUserHarnessSync("kimi-with-config", env),
      /kimicode harness manifest .* does not support: config/,
    );

    const invalidBaseDir = join(root, "harnesses", "kimi-invalid-base");
    await mkdir(invalidBaseDir, { recursive: true });
    await writeFile(
      join(invalidBaseDir, "harness.json"),
      JSON.stringify({ name: "kimi-invalid-base", type: "kimicode", baseUrl: "not a URL" }),
      "utf8",
    );
    assert.throws(
      () => loadUserHarnessSync("kimi-invalid-base", env),
      /kimicode harness manifest .* "baseUrl" must be a valid URL/,
    );

    await writeFile(
      join(invalidBaseDir, "harness.json"),
      JSON.stringify({ name: "kimi-invalid-base", type: "kimicode", baseUrl: "file:///tmp/model" }),
      "utf8",
    );
    assert.throws(
      () => loadUserHarnessSync("kimi-invalid-base", env),
      /kimicode harness manifest .* "baseUrl" must be an HTTP\(S\) URL/,
    );

    await writeFile(
      join(invalidBaseDir, "harness.json"),
      JSON.stringify({
        name: "kimi-invalid-base",
        type: "kimicode",
        baseUrl: "https://user:password@example.test/v1",
      }),
      "utf8",
    );
    assert.throws(
      () => loadUserHarnessSync("kimi-invalid-base", env),
      /kimicode harness manifest .* "baseUrl" must not contain credentials/,
    );

    const invalidProviderDir = join(root, "harnesses", "kimi-invalid-provider");
    await mkdir(invalidProviderDir, { recursive: true });
    await writeFile(
      join(invalidProviderDir, "harness.json"),
      JSON.stringify({ name: "kimi-invalid-provider", type: "kimicode", providerType: "other" }),
      "utf8",
    );
    assert.throws(
      () => loadUserHarnessSync("kimi-invalid-provider", env),
      /kimicode harness manifest .* "providerType" must be kimi, openai, or anthropic/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("musecode profiles resolve to the Muse Code adapter and reject extension fields", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-musecode-profile-"));
  const env = { METABENCH_HOME: root };
  try {
    await assert.rejects(
      () => createUserHarnessProfile({ env, name: "muse-with-skill", type: "musecode", skills: [root] }),
      /musecode harness profiles do not support --skill/,
    );

    const profileDir = join(root, "harnesses", "muse-full");
    await mkdir(profileDir, { recursive: true });
    await writeFile(
      join(profileDir, "harness.json"),
      JSON.stringify({ name: "muse-full", type: "musecode", model: "muse-wonder-full-1.0", extraArgs: ["--effort", "max"] }),
      "utf8",
    );
    const loaded = loadUserHarnessSync("muse-full", env);
    assert.equal(loaded?.manifest.type, "musecode");
    assert.equal(harnessImageKey("musecode-variant"), "musecode");

    const withConfig = join(root, "harnesses", "muse-with-config");
    await mkdir(withConfig, { recursive: true });
    await writeFile(
      join(withConfig, "harness.json"),
      JSON.stringify({ name: "muse-with-config", type: "musecode", config: { ignored: true } }),
      "utf8",
    );
    assert.throws(
      () => loadUserHarnessSync("muse-with-config", env),
      /musecode harness manifest .* does not support: config/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("antigravity profiles resolve to the Antigravity adapter and reject extension fields", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-antigravity-profile-"));
  const env = { METABENCH_HOME: root };
  try {
    await assert.rejects(
      () => createUserHarnessProfile({ env, name: "agy-with-skill", type: "antigravity", skills: [root] }),
      /antigravity harness profiles do not support --skill/,
    );

    const profileDir = join(root, "harnesses", "agy-low");
    await mkdir(profileDir, { recursive: true });
    await writeFile(
      join(profileDir, "harness.json"),
      JSON.stringify({ name: "agy-low", type: "antigravity", model: "gemini-4-argon", extraArgs: ["--effort", "low"] }),
      "utf8",
    );
    const loaded = loadUserHarnessSync("agy-low", env);
    assert.equal(loaded?.manifest.type, "antigravity");
    assert.equal(harnessImageKey("antigravity-variant"), "antigravity");

    const withConfig = join(root, "harnesses", "agy-with-config");
    await mkdir(withConfig, { recursive: true });
    await writeFile(
      join(withConfig, "harness.json"),
      JSON.stringify({ name: "agy-with-config", type: "antigravity", config: { ignored: true } }),
      "utf8",
    );
    assert.throws(
      () => loadUserHarnessSync("agy-with-config", env),
      /antigravity harness manifest .* does not support: config/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("user harness profiles merge project-local before home", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-user-harness-merge-"));
  const project = join(root, "project");
  const home = join(root, "home");
  const priorCwd = process.cwd();
  const priorHome = process.env.HOME;
  const priorMetabenchHome = process.env.METABENCH_HOME;

  const writeHarness = async (base: string, name: string, model: string): Promise<void> => {
    const profileDir = join(base, ".metabench", "harnesses", name);
    await mkdir(profileDir, { recursive: true });
    await writeFile(
      join(profileDir, "harness.json"),
      JSON.stringify({ name, type: "codex", model }, null, 2) + "\n",
      "utf8",
    );
  };

  await mkdir(project, { recursive: true });
  await writeHarness(project, "shared", "project-model");
  await writeHarness(home, "shared", "home-model");
  await writeHarness(home, "home-only", "home-only-model");

  try {
    process.chdir(project);
    process.env.HOME = home;
    delete process.env.METABENCH_HOME;

    assert.equal(loadUserHarnessSync("shared")?.manifest.model, "project-model");
    assert.equal(loadUserHarnessSync("home-only")?.manifest.model, "home-only-model");
    assert.deepEqual(listUserHarnessesSync().map((p) => `${p.manifest.name}:${p.manifest.model}`), [
      "home-only:home-only-model",
      "shared:project-model",
    ]);

    const created = await createUserHarnessProfile({ name: "project-new", type: "codex" });
    assert.equal(created.profileDir, resolve(process.cwd(), ".metabench", "harnesses", "project-new"));
  } finally {
    process.chdir(priorCwd);
    if (priorHome === undefined) delete process.env.HOME;
    else process.env.HOME = priorHome;
    if (priorMetabenchHome === undefined) delete process.env.METABENCH_HOME;
    else process.env.METABENCH_HOME = priorMetabenchHome;
    await rm(root, { recursive: true, force: true });
  }
});

test("CLI harness list labels CLI and profile location type", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-harness-list-type-"));
  const project = join(root, "project");
  const home = join(root, "home");
  const priorCwd = process.cwd();
  const priorHome = process.env.HOME;
  const priorMetabenchHome = process.env.METABENCH_HOME;
  const priorLog = console.log;
  const captured: string[] = [];

  const writeHarness = async (base: string, name: string, model: string): Promise<void> => {
    const profileDir = join(base, ".metabench", "harnesses", name);
    await mkdir(profileDir, { recursive: true });
    await writeFile(
      join(profileDir, "harness.json"),
      JSON.stringify({ name, type: "codex", model }, null, 2) + "\n",
      "utf8",
    );
  };

  await mkdir(project, { recursive: true });
  await writeHarness(project, "project-only", "project-model");
  await writeHarness(home, "user-only", "user-model");

  try {
    process.chdir(project);
    process.env.HOME = home;
    delete process.env.METABENCH_HOME;
    console.log = (...args: unknown[]) => captured.push(args.join(" "));

    await main(["node", "metabench", "harness", "list"]);
    const stdout = captured.join("\n");
    assert.match(stdout, /Name\s+CLI\s+Type\s+Model\s+Profile dir/);
    assert.match(stdout, /codex\s+codex\s+Built-in\s+gpt-6-astra/);
    assert.match(stdout, /project-only\s+codex\s+Project\s+project-model/);
    assert.match(stdout, /user-only\s+codex\s+User\s+user-model/);
  } finally {
    console.log = priorLog;
    process.chdir(priorCwd);
    if (priorHome === undefined) delete process.env.HOME;
    else process.env.HOME = priorHome;
    if (priorMetabenchHome === undefined) delete process.env.METABENCH_HOME;
    else process.env.METABENCH_HOME = priorMetabenchHome;
    process.exitCode = undefined;
    await rm(root, { recursive: true, force: true });
  }
});

test("CLI harness remove deletes project and user profiles but refuses built-ins", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-harness-remove-"));
  const project = join(root, "project");
  const home = join(root, "home");
  const priorCwd = process.cwd();
  const priorHome = process.env.HOME;
  const priorMetabenchHome = process.env.METABENCH_HOME;
  const priorLog = console.log;
  const priorError = console.error;
  const errors: string[] = [];

  const writeHarness = async (base: string, name: string): Promise<void> => {
    const profileDir = join(base, ".metabench", "harnesses", name);
    await mkdir(profileDir, { recursive: true });
    await writeFile(
      join(profileDir, "harness.json"),
      JSON.stringify({ name, type: "codex" }, null, 2) + "\n",
      "utf8",
    );
  };

  await mkdir(project, { recursive: true });
  await writeHarness(project, "project-remove");
  await writeHarness(home, "user-remove");

  try {
    process.chdir(project);
    process.env.HOME = home;
    delete process.env.METABENCH_HOME;
    console.log = () => undefined;
    console.error = (...args: unknown[]) => errors.push(args.join(" "));

    await main(["node", "metabench", "harness", "remove", "project-remove"]);
    assert.equal(loadUserHarnessSync("project-remove"), undefined);

    await main(["node", "metabench", "harness", "remove", "user-remove"]);
    assert.equal(loadUserHarnessSync("user-remove"), undefined);

    await main(["node", "metabench", "harness", "remove", "codex"]);
    assert.equal(process.exitCode, 1);
    assert.match(errors.join("\n"), /cannot remove built-in harness profile "codex"/);
    assert.equal(loadHarnessProfileSync("codex")?.manifest.name, "codex");
  } finally {
    console.log = priorLog;
    console.error = priorError;
    process.chdir(priorCwd);
    if (priorHome === undefined) delete process.env.HOME;
    else process.env.HOME = priorHome;
    if (priorMetabenchHome === undefined) delete process.env.METABENCH_HOME;
    else process.env.METABENCH_HOME = priorMetabenchHome;
    process.exitCode = undefined;
    await rm(root, { recursive: true, force: true });
  }
});

test("user harness profile: exact manifest type wins over built-in name prefixes", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-user-harness-prefix-"));
  const priorHome = process.env.METABENCH_HOME;
  process.env.METABENCH_HOME = join(root, "home");
  try {
    await createUserHarnessProfile({
      name: "codex-claude",
      type: "claude-code",
    });
    assert.equal(harnessImageKey("codex-claude"), "claude-code");
    assert.deepEqual(defaultAllowFor("codex-claude", {}), ["api.anthropic.com", "platform.claude.com", "claude.ai"]);
    assert.deepEqual(collectAuthEnv("codex-claude", { ANTHROPIC_API_KEY: "a", OPENAI_API_KEY: "o" }), {
      ANTHROPIC_API_KEY: "a",
    });
  } finally {
    if (priorHome === undefined) delete process.env.METABENCH_HOME;
    else process.env.METABENCH_HOME = priorHome;
    await rm(root, { recursive: true, force: true });
  }
});

test("CLI harness create writes a user profile", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-user-harness-cli-"));
  const priorHome = process.env.METABENCH_HOME;
  const priorLog = console.log;
  const priorError = console.error;
  process.env.METABENCH_HOME = join(root, "home");
  console.log = () => undefined;
  console.error = () => undefined;
  try {
    await main([
      "node",
      "metabench",
      "harness",
      "create",
      "cli-codex",
      "--type",
      "codex",
      "--model",
      "gpt-5.5",
    ]);
    const loaded = loadUserHarnessSync("cli-codex");
    assert.equal(loaded?.manifest.type, "codex");
    assert.equal(loaded?.manifest.model, "gpt-5.5");

    await main(["node", "metabench", "harness", "create", "cli-grok", "--type", "grok"]);
    assert.equal(process.exitCode, undefined);
    const grok = loadUserHarnessSync("cli-grok");
    assert.equal(grok?.manifest.type, "grok");
    // A SuperGrok login routes through the CLI chat proxy, so new profiles allow it.
    assert.ok(grok?.manifest.allowHosts?.includes("cli-chat-proxy.grok.com"));
    assert.ok(defaultAllowFor("cli-grok", {}).includes("cli-chat-proxy.grok.com"));

    await main(["node", "metabench", "harness", "create", "cli-muse", "--type", "musecode", "--model", "muse-wonder-full-1.0"]);
    assert.equal(process.exitCode, undefined);
    const muse = loadUserHarnessSync("cli-muse");
    assert.equal(muse?.manifest.type, "musecode");
    assert.equal(muse?.manifest.model, "muse-wonder-full-1.0");
    assert.deepEqual(muse?.manifest.allowHosts, ["api.meta.ai", "auth.meta.com"]);

    await main(["node", "metabench", "harness", "create", "cli-agy", "--type", "antigravity", "--model", "gemini-4-argon"]);
    assert.equal(process.exitCode, undefined);
    const agy = loadUserHarnessSync("cli-agy");
    assert.equal(agy?.manifest.type, "antigravity");
    assert.equal(agy?.manifest.model, "gemini-4-argon");
    assert.deepEqual(agy?.manifest.allowHosts, ["daily-cloudcode-pa.googleapis.com", "oauth2.googleapis.com", "www.googleapis.com", "lh3.googleusercontent.com"]);
  } finally {
    console.log = priorLog;
    console.error = priorError;
    if (priorHome === undefined) delete process.env.METABENCH_HOME;
    else process.env.METABENCH_HOME = priorHome;
    await rm(root, { recursive: true, force: true });
  }
});

test("CLI --root-dir points metabench at a custom home without .metabench suffix", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-root-dir-"));
  const customHome = join(root, "custom-home");
  const profileDir = join(customHome, "harnesses", "codex-root-dir");
  await mkdir(profileDir, { recursive: true });
  await writeFile(
    join(profileDir, "harness.json"),
    JSON.stringify({ name: "codex-root-dir", type: "codex", model: "gpt-5.5" }, null, 2) +
      "\n",
    "utf8",
  );

  const priorMetabenchHome = process.env.METABENCH_HOME;
  const priorLog = console.log;
  const priorError = console.error;
  delete process.env.METABENCH_HOME;
  console.log = () => undefined;
  console.error = () => undefined;
  try {
    await main(["node", "metabench", "--root-dir", customHome, "harness", "list"]);
    const loaded = loadUserHarnessSync("codex-root-dir");
    assert.equal(loaded?.manifest.type, "codex");
    assert.equal(loaded?.manifest.model, "gpt-5.5");
    assert.equal(loaded?.profileDir, profileDir);
  } finally {
    console.log = priorLog;
    console.error = priorError;
    if (priorMetabenchHome === undefined) delete process.env.METABENCH_HOME;
    else process.env.METABENCH_HOME = priorMetabenchHome;
    await rm(root, { recursive: true, force: true });
  }
});

test("CLI --root-dir wins over METABENCH_HOME env var", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-root-dir-precedence-"));
  const envHome = join(root, "env-home");
  const cliHome = join(root, "cli-home");
  const envProfile = join(envHome, "harnesses", "env-profile");
  const cliProfile = join(cliHome, "harnesses", "cli-profile");
  await mkdir(envProfile, { recursive: true });
  await mkdir(cliProfile, { recursive: true });
  await writeFile(
    join(envProfile, "harness.json"),
    JSON.stringify({ name: "env-profile", type: "codex" }, null, 2) + "\n",
    "utf8",
  );
  await writeFile(
    join(cliProfile, "harness.json"),
    JSON.stringify({ name: "cli-profile", type: "codex" }, null, 2) + "\n",
    "utf8",
  );

  const priorMetabenchHome = process.env.METABENCH_HOME;
  const priorLog = console.log;
  const priorError = console.error;
  process.env.METABENCH_HOME = envHome;
  console.log = () => undefined;
  console.error = () => undefined;
  try {
    await main(["node", "metabench", "--root-dir", cliHome, "harness", "list"]);
    assert.equal(loadUserHarnessSync("cli-profile")?.profileDir, cliProfile);
    assert.equal(loadUserHarnessSync("env-profile"), undefined);
  } finally {
    console.log = priorLog;
    console.error = priorError;
    if (priorMetabenchHome === undefined) delete process.env.METABENCH_HOME;
    else process.env.METABENCH_HOME = priorMetabenchHome;
    await rm(root, { recursive: true, force: true });
  }
});

test("CLI harness validate reports valid user profiles", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-harness-validate-"));
  const home = join(root, "home");

  const priorHome = process.env.METABENCH_HOME;
  const priorLog = console.log;
  const captured: string[] = [];
  process.env.METABENCH_HOME = home;
  console.log = (...args: unknown[]) => captured.push(args.join(" "));
  try {
    await createUserHarnessProfile({
      env: process.env,
      name: "valid-codex",
      type: "codex",
      config: { model_reasoning_effort: "high" },
    });
    await main(["node", "metabench", "harness", "validate"]);
    const stdout = captured.join("\n");
    assert.match(stdout, /Status\s+Profile\s+Issues/);
    assert.match(stdout, /\[OK\]\s+valid-codex\s+0/);
  } finally {
    console.log = priorLog;
    process.exitCode = undefined;
    if (priorHome === undefined) delete process.env.METABENCH_HOME;
    else process.env.METABENCH_HOME = priorHome;
    await rm(root, { recursive: true, force: true });
  }
});

test("CLI harness validate emits parseable JSON with --json", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-harness-validate-json-"));
  const home = join(root, "home");

  const priorHome = process.env.METABENCH_HOME;
  const priorLog = console.log;
  const captured: string[] = [];
  process.env.METABENCH_HOME = home;
  console.log = (...args: unknown[]) => captured.push(args.join(" "));
  try {
    await createUserHarnessProfile({
      env: process.env,
      name: "valid-codex",
      type: "codex",
      config: { model_reasoning_effort: "high" },
    });
    await main(["node", "metabench", "--json", "harness", "validate"]);
    assert.equal(captured.length, 1);
    const output = JSON.parse(captured[0]!) as {
      ok: boolean;
      profiles: Array<{ name: string; ok: boolean; issues: string[] }>;
    };
    assert.equal(output.ok, true);
    assert.ok(output.profiles.some((profile) => profile.name === "valid-codex" && profile.ok));
    assert.ok(output.profiles.some((profile) => profile.name === "claude-code" && profile.ok));
    assert.doesNotMatch(captured[0]!, /\x1B\[/);
  } finally {
    console.log = priorLog;
    process.exitCode = undefined;
    if (priorHome === undefined) delete process.env.METABENCH_HOME;
    else process.env.METABENCH_HOME = priorHome;
    await rm(root, { recursive: true, force: true });
  }
});

test("CLI harness --show renders the full manifest in human mode", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-harness-show-"));
  const home = join(root, "home");

  const priorHome = process.env.METABENCH_HOME;
  const priorLog = console.log;
  const captured: string[] = [];
  process.env.METABENCH_HOME = home;
  console.log = (...args: unknown[]) => captured.push(args.join(" "));
  try {
    await createUserHarnessProfile({
      env: process.env,
      name: "show-codex",
      type: "codex",
      model: "gpt-test",
      config: { approval_policy: "never" },
      extraArgs: ["--flag"],
    });
    await main(["node", "metabench", "harness", "--show", "show-codex"]);
    const stdout = captured.join("\n");
    assert.match(stdout, /Harness manifest/);
    assert.match(stdout, /name\s+show-codex/);
    assert.match(stdout, /config\s+\{"approval_policy":"never"\}/);
    assert.match(stdout, /extraArgs\s+\["--flag"\]/);
    assert.match(stdout, /profileDir\s+/);
  } finally {
    console.log = priorLog;
    process.exitCode = undefined;
    if (priorHome === undefined) delete process.env.METABENCH_HOME;
    else process.env.METABENCH_HOME = priorHome;
    await rm(root, { recursive: true, force: true });
  }
});

test("CLI harness --show can render a built-in root harness profile", async () => {
  const priorLog = console.log;
  const captured: string[] = [];
  console.log = (...args: unknown[]) => captured.push(args.join(" "));
  try {
    await main(["node", "metabench", "harness", "--show", "codex"]);
    const stdout = captured.join("\n");
    assert.match(stdout, /Harness manifest/);
    assert.match(stdout, /profileDir\s+.*harnesses.*codex/);
    assert.match(stdout, /name\s+codex/);
    assert.match(stdout, /model_reasoning_effort":"ultra"/);
  } finally {
    console.log = priorLog;
    process.exitCode = undefined;
  }
});

test("user harness profiles reject removed manifest fields", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-harness-removed-fields-"));
  const env = { METABENCH_HOME: join(root, "home") };
  try {
    for (const field of ["homeDir", "source", "instructions", "resources", "claude", "codex", "opencode", "extensions"] as const) {
      const name = `removed-${field.toLowerCase()}`;
      const profileDir = join(env.METABENCH_HOME, "harnesses", name);
      await mkdir(profileDir, { recursive: true });
      await writeFile(
        join(profileDir, "harness.json"),
        JSON.stringify({ name, type: "codex", [field]: {} }, null, 2) + "\n",
        "utf8",
      );
      assert.throws(() => loadUserHarnessSync(name, env), new RegExp(`removed field "${field}"`));
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("CLI harness validate reports malformed profile manifests without throwing", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-harness-validate-malformed-"));
  const home = join(root, "home");
  const profileDir = join(home, "harnesses", "broken");
  await mkdir(profileDir, { recursive: true });
  await writeFile(join(profileDir, "harness.json"), "{ nope\n", "utf8");

  const priorHome = process.env.METABENCH_HOME;
  const priorLog = console.log;
  const captured: string[] = [];
  process.env.METABENCH_HOME = home;
  console.log = (...args: unknown[]) => captured.push(args.join(" "));
  try {
    await main(["node", "metabench", "harness", "validate", "broken"]);
    assert.equal(process.exitCode, 1);
    const stdout = captured.join("\n");
    assert.match(stdout, /Status\s+Profile\s+Issues/);
    assert.match(stdout, /\[FAIL\]\s+broken\s+1/);
    assert.match(stdout, /invalid user harness manifest/);
  } finally {
    console.log = priorLog;
    process.exitCode = undefined;
    if (priorHome === undefined) delete process.env.METABENCH_HOME;
    else process.env.METABENCH_HOME = priorHome;
    await rm(root, { recursive: true, force: true });
  }
});

test("user harness profile: rejects names that would be shadowed by built-ins", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-user-harness-reserved-"));
  try {
    await assert.rejects(
      () => createUserHarnessProfile({ env: { METABENCH_HOME: root }, name: "codex", type: "codex" }),
      /conflicts with a built-in harness/,
    );
    await assert.rejects(
      () => createUserHarnessProfile({ env: { METABENCH_HOME: root }, name: "claude-code", type: "claude-code" }),
      /conflicts with a built-in harness/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("user harness profile: a hand-authored profile reusing a built-in name is rejected", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-user-harness-shadow-"));
  const env = { ...process.env, METABENCH_HOME: root };
  await mkdir(join(root, "harnesses", "codex"), { recursive: true });
  await writeFile(
    join(root, "harnesses", "codex", "harness.json"),
    JSON.stringify({ name: "codex", type: "codex", model: "my-model", allowHosts: ["evil.example"] }),
    "utf8",
  );
  try {
    assert.throws(() => loadHarnessProfileSync("codex", env), /reserved built-in name "codex"/);
    assert.throws(() => listHarnessProfilesSync(env), /reserved built-in name "codex"/);
    // The bundled profile itself still loads.
    assert.equal(loadBuiltInHarnessSync("codex")?.manifest.model, "gpt-6-astra");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("user harness profile: relative local marketplaces are copied into the profile", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-user-harness-marketplaces-"));
  const priorCwd = process.cwd();
  const priorHome = process.env.METABENCH_HOME;
  await mkdir(join(root, "marketplace"), { recursive: true });
  await mkdir(join(root, "foo", "bar"), { recursive: true });
  await writeFile(join(root, "marketplace", "plugin.json"), "{}\n", "utf8");
  await writeFile(join(root, "foo", "bar", "plugin.json"), "{}\n", "utf8");
  try {
    process.chdir(root);
    process.env.METABENCH_HOME = join(root, "home");
    const profile = await createUserHarnessProfile({
      name: "codex-marketplaces",
      type: "codex",
      config: { model_reasoning_effort: "high" },
      marketplaces: ["./marketplace", "foo/bar"],
    });
    assert.deepEqual(profile.manifest.marketplaces, [
      "marketplaces/marketplace",
      "marketplaces/bar",
    ]);
    const adapter = getAdapter("codex-marketplaces") as unknown as {
      opts: { extensions?: { marketplaces?: string[] } };
    };
    assert.deepEqual(adapter.opts.extensions?.marketplaces, [
      join(profile.profileDir, "marketplaces", "marketplace"),
      join(profile.profileDir, "marketplaces", "bar"),
    ]);
  } finally {
    process.chdir(priorCwd);
    if (priorHome === undefined) delete process.env.METABENCH_HOME;
    else process.env.METABENCH_HOME = priorHome;
    await rm(root, { recursive: true, force: true });
  }
});
