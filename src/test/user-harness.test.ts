import { test } from "node:test";
import assert from "node:assert/strict";
import { cp, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { harnessImageKey } from "../adapters/harness-images.js";
import { getAdapter, listAdapters } from "../adapters/registry.js";
import {
  USER_HARNESS_SCHEMA,
  createUserHarnessProfile,
  listHarnessProfilesSync,
  listUserHarnessesSync,
  loadHarnessProfileSync,
  loadUserHarnessSync,
  resolveProfilePath,
} from "../adapters/user-harness.js";
import { collectAuthEnv } from "../adapters/launch.js";
import { defaultAllowFor } from "../runner/network-allowlist.js";
import { main } from "../cli.js";

test("built-in harness profiles load from root harnesses by default", async () => {
  const names = listHarnessProfilesSync().map((p) => p.manifest.name);
  for (const name of ["codex", "omx-codex", "claude-code", "omc-claude-code"]) {
    assert.ok(names.includes(name), `expected built-in profile ${name}`);
  }

  const omx = loadHarnessProfileSync("omx-codex");
  assert.ok(omx);
  assert.equal(omx.manifest.resources?.homeDir, ".codex");
  assert.equal(omx.profileDir, join(process.cwd(), "harnesses", "omx-codex"));
  assert.equal(harnessImageKey("omx-codex"), "codex");
  assert.ok(defaultAllowFor("omx-codex", {}).includes("chatgpt.com"));

  const omc = loadHarnessProfileSync("omc-claude-code");
  assert.ok(omc);
  assert.equal(omc.manifest.resources?.homeDir, ".claude");
  assert.equal(harnessImageKey("omc-claude-code"), "claude-code");
  assert.ok(defaultAllowFor("omc-claude-code", {}).includes("claude.ai"));

  const adapter = getAdapter("omx-codex") as unknown as {
    name: string;
    opts: {
      model?: string;
      homeTemplateDir?: string;
      instructions?: string;
      extensions?: { skills?: { source: string }[]; config?: Record<string, string> };
    };
  };
  assert.equal(adapter.name, "omx-codex");
  assert.equal(adapter.opts.model, "gpt-5.5");
  assert.equal(adapter.opts.homeTemplateDir, join(process.cwd(), "harnesses", "omx-codex", ".codex"));
  assert.match(adapter.opts.instructions ?? "", /OMX-aware Codex profile/);
  assert.equal(
    adapter.opts.extensions?.skills?.[0]?.source,
    join(process.cwd(), "harnesses", "omx-codex", ".codex", "skills", "oh-my-codex"),
  );
  assert.deepEqual(adapter.opts.extensions?.config, { model_reasoning_effort: "high" });
});

test("stock built-in harness profiles provide defaults while env still overrides", () => {
  const priorCodexModel = process.env.METABENCH_CODEX_MODEL;
  const priorCodexConfig = process.env.METABENCH_CODEX_CONFIG;
  const priorClaudeModel = process.env.METABENCH_CLAUDE_MODEL;
  try {
    delete process.env.METABENCH_CODEX_MODEL;
    delete process.env.METABENCH_CODEX_CONFIG;
    delete process.env.METABENCH_CLAUDE_MODEL;

    const codex = getAdapter("codex") as unknown as {
      opts: { model?: string; extensions?: { config?: Record<string, string> } };
    };
    assert.equal(codex.opts.model, "gpt-5.5");
    assert.deepEqual(codex.opts.extensions?.config, { model_reasoning_effort: "high" });

    const claude = getAdapter("claude-code") as unknown as { opts: { model?: string } };
    assert.equal(claude.opts.model, "claude-opus-4-8");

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
  } finally {
    if (priorCodexModel === undefined) delete process.env.METABENCH_CODEX_MODEL;
    else process.env.METABENCH_CODEX_MODEL = priorCodexModel;
    if (priorCodexConfig === undefined) delete process.env.METABENCH_CODEX_CONFIG;
    else process.env.METABENCH_CODEX_CONFIG = priorCodexConfig;
    if (priorClaudeModel === undefined) delete process.env.METABENCH_CLAUDE_MODEL;
    else process.env.METABENCH_CLAUDE_MODEL = priorClaudeModel;
  }
});

test("user harness profile: creates a codex profile from local config and resolves as an adapter", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-user-harness-"));
  const localCodex = join(root, ".codex");
  const marketplace = join(root, "marketplace");
  const skill = join(root, "skills", "probe");
  const agents = join(root, "AGENTS.md");
  await mkdir(localCodex, { recursive: true });
  await mkdir(marketplace, { recursive: true });
  await mkdir(skill, { recursive: true });
  await writeFile(join(localCodex, "auth.json"), '{"token":"copied"}\n', "utf8");
  await writeFile(join(marketplace, "plugin.json"), "{}\n", "utf8");
  await writeFile(join(skill, "SKILL.md"), "---\nname: probe\n---\n", "utf8");
  await writeFile(agents, "Use profile-specific Codex instructions.\n", "utf8");

  const priorHome = process.env.METABENCH_HOME;
  process.env.METABENCH_HOME = join(root, "home");
  try {
    const profile = await createUserHarnessProfile({
      env: process.env,
      name: "nightly",
      fromLocal: localCodex,
      model: "gpt-5.5",
      agentsMd: agents,
      skills: [skill],
      marketplaces: [marketplace],
      plugins: ["reviewer@codex-plugins"],
      config: { model_reasoning_effort: "high", approval_policy: "never" },
    });

    assert.equal(profile.manifest.name, "nightly");
    assert.equal(profile.manifest.type, "codex");
    assert.equal(profile.manifest.homeDir, "home");
    assert.equal(await readFile(join(profile.profileDir, "home", "auth.json"), "utf8"), '{"token":"copied"}\n');
    assert.deepEqual(profile.manifest.codex?.extensions?.config, {
      model_reasoning_effort: "high",
      approval_policy: "never",
    });
    assert.equal(profile.manifest.codex?.extensions?.marketplaces?.[0], "marketplaces/marketplace");
    assert.equal(profile.manifest.instructions?.agentsMd, "AGENTS.md");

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
        homeTemplateDir?: string;
        instructions?: string;
        extensions?: { skills?: { source: string }[]; marketplaces?: string[] };
      };
    };
    assert.equal(adapter.name, "nightly");
    assert.equal(adapter.opts.model, "gpt-5.5");
    assert.equal(adapter.opts.homeTemplateDir, resolveProfilePath(profile.profileDir, "home"));
    assert.equal(adapter.opts.extensions?.marketplaces?.[0], join(profile.profileDir, "marketplaces", "marketplace"));
    assert.equal(adapter.opts.extensions?.skills?.[0]?.source, skill);
    assert.match(adapter.opts.instructions ?? "", /Use profile-specific Codex instructions/);
  } finally {
    if (priorHome === undefined) delete process.env.METABENCH_HOME;
    else process.env.METABENCH_HOME = priorHome;
    await rm(root, { recursive: true, force: true });
  }
});

test("user harness profile: creates opencode from local config in the adapter home layout", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-user-harness-"));
  const localOpencode = join(root, ".config", "opencode");
  await mkdir(localOpencode, { recursive: true });
  await writeFile(join(localOpencode, "opencode.json"), '{"model":"openai/gpt-5"}\n', "utf8");

  const env = { METABENCH_HOME: join(root, "home") };
  try {
    const profile = await createUserHarnessProfile({
      env,
      name: "oc-local",
      type: "opencode",
      fromLocal: localOpencode,
    });
    assert.equal(profile.manifest.type, "opencode");
    assert.equal(profile.manifest.source?.copied_to, "home/config/opencode");
    assert.equal(await readFile(join(profile.profileDir, "home", "opencode.json"), "utf8"), '{"model":"openai/gpt-5"}\n');
    assert.equal(listUserHarnessesSync(env).map((p) => p.manifest.name).join(","), "oc-local");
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
      JSON.stringify({ schema: USER_HARNESS_SCHEMA, name, type: "codex", model }, null, 2) + "\n",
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
      JSON.stringify({ schema: USER_HARNESS_SCHEMA, name, type: "codex", model }, null, 2) + "\n",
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
    assert.match(stdout, /codex\s+codex\s+Built-in\s+gpt-5\.5/);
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
      JSON.stringify({ schema: USER_HARNESS_SCHEMA, name, type: "codex" }, null, 2) + "\n",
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
    assert.deepEqual(defaultAllowFor("codex-claude", {}), ["api.anthropic.com"]);
    assert.deepEqual(collectAuthEnv("codex-claude", { ANTHROPIC_API_KEY: "a", OPENAI_API_KEY: "o" }), {
      ANTHROPIC_API_KEY: "a",
    });
  } finally {
    if (priorHome === undefined) delete process.env.METABENCH_HOME;
    else process.env.METABENCH_HOME = priorHome;
    await rm(root, { recursive: true, force: true });
  }
});

test("user harness profile: copied homes skip Unix socket files", async () => {
  const root = await mkdtemp(join(tmpdir(), "mb-"));
  const localCodex = join(root, "c");
  const socketPath = join(localCodex, "s");
  await mkdir(localCodex, { recursive: true });
  await writeFile(join(localCodex, "auth.json"), "{}\n", "utf8");
  const server = createServer();
  let listening = false;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      listening = true;
      resolve();
    });
  });
  try {
    const profile = await createUserHarnessProfile({
      env: { METABENCH_HOME: join(root, "home") },
      name: "codex-socket",
      type: "codex",
      fromLocal: localCodex,
    });
    assert.equal(await readFile(join(profile.profileDir, "home", "auth.json"), "utf8"), "{}\n");
    await assert.rejects(() => readFile(join(profile.profileDir, "home", "fsmonitor.ipc"), "utf8"));
  } finally {
    if (listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

test("user harness profile: codex from-local copies portable config subset", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-user-harness-codex-slim-"));
  const localCodex = join(root, ".codex");
  await mkdir(join(localCodex, "skills", "probe"), { recursive: true });
  await mkdir(join(localCodex, "plugins", "cache", "local", "p"), { recursive: true });
  await mkdir(join(localCodex, "plugins", ".plugin-appserver"), { recursive: true });
  await mkdir(join(localCodex, "sessions"), { recursive: true });
  await mkdir(join(localCodex, "worktrees"), { recursive: true });
  await mkdir(join(localCodex, "cache"), { recursive: true });
  await mkdir(join(localCodex, "generated_images"), { recursive: true });
  await writeFile(join(localCodex, "auth.json"), "{}\n", "utf8");
  await writeFile(join(localCodex, "config.toml"), "model = \"gpt-5.5\"\n", "utf8");
  await writeFile(join(localCodex, "AGENTS.md"), "Use local agents.\n", "utf8");
  await writeFile(join(localCodex, "skills", "probe", "SKILL.md"), "---\nname: probe\n---\n", "utf8");
  await writeFile(join(localCodex, "plugins", "cache", "local", "p", "plugin.json"), "{}\n", "utf8");
  await writeFile(join(localCodex, "plugins", ".plugin-appserver", "state.json"), "{}\n", "utf8");
  await writeFile(join(localCodex, "sessions", "old.jsonl"), "{}\n", "utf8");
  await writeFile(join(localCodex, "worktrees", "big.txt"), "x\n", "utf8");
  await writeFile(join(localCodex, "cache", "blob"), "x\n", "utf8");
  await writeFile(join(localCodex, "logs_2.sqlite"), "sqlite\n", "utf8");
  await writeFile(join(localCodex, "generated_images", "image.png"), "png\n", "utf8");
  try {
    const profile = await createUserHarnessProfile({
      env: { METABENCH_HOME: join(root, "home") },
      name: "codex-slim",
      type: "codex",
      fromLocal: localCodex,
    });
    const copiedHome = join(profile.profileDir, "home");
    assert.equal(await readFile(join(copiedHome, "config.toml"), "utf8"), "model = \"gpt-5.5\"\n");
    assert.equal(await readFile(join(copiedHome, "skills", "probe", "SKILL.md"), "utf8"), "---\nname: probe\n---\n");
    assert.equal(await readFile(join(copiedHome, "plugins", "cache", "local", "p", "plugin.json"), "utf8"), "{}\n");
    await assert.rejects(() => readFile(join(copiedHome, "plugins", ".plugin-appserver", "state.json"), "utf8"));
    await assert.rejects(() => readFile(join(copiedHome, "sessions", "old.jsonl"), "utf8"));
    await assert.rejects(() => readFile(join(copiedHome, "worktrees", "big.txt"), "utf8"));
    await assert.rejects(() => readFile(join(copiedHome, "cache", "blob"), "utf8"));
    await assert.rejects(() => readFile(join(copiedHome, "logs_2.sqlite"), "utf8"));
    await assert.rejects(() => readFile(join(copiedHome, "generated_images", "image.png"), "utf8"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("user harness profile: opencode config overrides merge onto copied templates", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-user-harness-opencode-merge-"));
  const localOpencode = join(root, ".config", "opencode");
  const priorHome = process.env.METABENCH_HOME;
  await mkdir(localOpencode, { recursive: true });
  await writeFile(
    join(localOpencode, "opencode.json"),
    JSON.stringify({
      provider: { openai: { options: { apiKey: "from-template" } } },
      model: "openai/gpt-4o",
      custom: true,
    }) + "\n",
    "utf8",
  );
  try {
    process.env.METABENCH_HOME = join(root, "home");
    await createUserHarnessProfile({
      name: "oc-merge",
      type: "opencode",
      fromLocal: localOpencode,
      config: { model: "openai/gpt-5", theme: "dark" },
    });
    const adapter = getAdapter("oc-merge") as unknown as {
      prepareHome(): Promise<void>;
      opencodeHome?: string;
    };
    await adapter.prepareHome();
    const merged = JSON.parse(await readFile(join(adapter.opencodeHome!, "opencode.json"), "utf8"));
    assert.deepEqual(merged.provider, { openai: { options: { apiKey: "from-template" } } });
    assert.equal(merged.model, "openai/gpt-5");
    assert.equal(merged.theme, "dark");
    assert.equal(merged.custom, true);
  } finally {
    if (priorHome === undefined) delete process.env.METABENCH_HOME;
    else process.env.METABENCH_HOME = priorHome;
    await rm(root, { recursive: true, force: true });
  }
});

test("CLI harness create writes a user profile from a local codex home", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-user-harness-cli-"));
  const localCodex = join(root, ".codex");
  await mkdir(localCodex, { recursive: true });
  await writeFile(join(localCodex, "auth.json"), "{}\n", "utf8");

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
      "--from-local",
      localCodex,
      "--model",
      "gpt-5.5",
    ]);
    const loaded = loadUserHarnessSync("cli-codex");
    assert.equal(loaded?.manifest.type, "codex");
    assert.equal(loaded?.manifest.model, "gpt-5.5");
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
    JSON.stringify({ schema: USER_HARNESS_SCHEMA, name: "codex-root-dir", type: "codex", model: "gpt-5.5" }, null, 2) +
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
    JSON.stringify({ schema: USER_HARNESS_SCHEMA, name: "env-profile", type: "codex" }, null, 2) + "\n",
    "utf8",
  );
  await writeFile(
    join(cliProfile, "harness.json"),
    JSON.stringify({ schema: USER_HARNESS_SCHEMA, name: "cli-profile", type: "codex" }, null, 2) + "\n",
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
  const localCodex = join(root, ".codex");
  await mkdir(localCodex, { recursive: true });
  await writeFile(join(localCodex, "auth.json"), "{}\n", "utf8");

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
      fromLocal: localCodex,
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
  const localCodex = join(root, ".codex");
  await mkdir(localCodex, { recursive: true });
  await writeFile(join(localCodex, "auth.json"), "{}\n", "utf8");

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
      fromLocal: localCodex,
    });
    await main(["node", "metabench", "--json", "harness", "validate"]);
    assert.equal(captured.length, 1);
    const output = JSON.parse(captured[0]!) as {
      ok: boolean;
      profiles: Array<{ name: string; ok: boolean; issues: string[] }>;
    };
    assert.equal(output.ok, true);
    assert.ok(output.profiles.some((profile) => profile.name === "valid-codex" && profile.ok));
    assert.ok(output.profiles.some((profile) => profile.name === "omx-codex" && profile.ok));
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
  const localCodex = join(root, ".codex");
  await mkdir(localCodex, { recursive: true });
  await writeFile(join(localCodex, "auth.json"), "{}\n", "utf8");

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
      fromLocal: localCodex,
      model: "gpt-test",
      config: { approval_policy: "never" },
      extraArgs: ["--flag"],
    });
    await main(["node", "metabench", "harness", "--show", "show-codex"]);
    const stdout = captured.join("\n");
    assert.match(stdout, /Harness manifest/);
    assert.match(stdout, /schema\s+metabench\/harness\/v1/);
    assert.match(stdout, /name\s+show-codex/);
    assert.match(stdout, /homeDir\s+home/);
    assert.match(stdout, /source\s+\{/);
    assert.match(stdout, /codex\s+\{"extensions":\{"config":\{"approval_policy":"never"\}\}/);
    assert.match(stdout, /"extraArgs":\["--flag"\]/);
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
    await main(["node", "metabench", "harness", "--show", "omx-codex"]);
    const stdout = captured.join("\n");
    assert.match(stdout, /Harness manifest/);
    assert.match(stdout, /profileDir\s+.*harnesses.*omx-codex/);
    assert.match(stdout, /name\s+omx-codex/);
    assert.match(stdout, /homeDir":"\.codex"/);
  } finally {
    console.log = priorLog;
    process.exitCode = undefined;
  }
});

test("CLI harness validate fails profiles with missing resources", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-harness-validate-fail-"));
  const home = join(root, "home");
  const profileDir = join(home, "harnesses", "broken");
  await mkdir(profileDir, { recursive: true });
  await writeFile(
    join(profileDir, "harness.json"),
    JSON.stringify({ schema: USER_HARNESS_SCHEMA, name: "broken", type: "codex", homeDir: "missing-home" }, null, 2) +
      "\n",
    "utf8",
  );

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
    assert.match(stdout, /homeDir is not a directory: missing-home/);
  } finally {
    console.log = priorLog;
    process.exitCode = undefined;
    if (priorHome === undefined) delete process.env.METABENCH_HOME;
    else process.env.METABENCH_HOME = priorHome;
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

test("CLI harness create --from-dir snapshots one config dir and --overwrite replaces it", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-user-harness-cli-alias-"));
  const localClaude = join(root, ".claude");
  const replacementClaude = join(root, "replacement", ".claude");
  await mkdir(localClaude, { recursive: true });
  await mkdir(replacementClaude, { recursive: true });
  await writeFile(join(localClaude, "settings.json"), '{"profile":"original"}\n', "utf8");
  await writeFile(join(replacementClaude, "settings.json"), '{"profile":"replacement"}\n', "utf8");

  const priorHome = process.env.METABENCH_HOME;
  const priorLog = console.log;
  const priorError = console.error;
  process.env.METABENCH_HOME = join(root, "home");
  console.log = () => undefined;
  console.error = () => undefined;
  try {
    await main(["node", "metabench", "harness", "create", "--from-dir", localClaude]);
    await assert.rejects(
      () => main(["node", "metabench", "harness", "create", "--from-dir", replacementClaude]),
      /already exists; pass --overwrite/,
    );
    await main([
      "node",
      "metabench",
      "harness",
      "create",
      "--from-dir",
      replacementClaude,
      "--overwrite",
    ]);

    const loaded = loadUserHarnessSync("claude-code-local");
    assert.equal(loaded?.manifest.type, "claude-code");
    assert.equal(loaded?.manifest.source?.path, replacementClaude);
    assert.equal(await readFile(join(loaded!.profileDir, "home", "settings.json"), "utf8"), '{"profile":"replacement"}\n');
  } finally {
    console.log = priorLog;
    console.error = priorError;
    if (priorHome === undefined) delete process.env.METABENCH_HOME;
    else process.env.METABENCH_HOME = priorHome;
    await rm(root, { recursive: true, force: true });
  }
});

test("CLI harness create --from-local auto-creates detected local profiles", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-user-harness-cli-auto-"));
  const fakeHome = join(root, "user");
  await mkdir(join(fakeHome, ".claude"), { recursive: true });
  await mkdir(join(fakeHome, ".codex"), { recursive: true });
  await writeFile(join(fakeHome, ".claude", ".credentials.json"), "{}\n", "utf8");
  await writeFile(join(fakeHome, ".codex", "auth.json"), "{}\n", "utf8");

  const priorMetabenchHome = process.env.METABENCH_HOME;
  const priorHome = process.env.HOME;
  const priorLog = console.log;
  const priorError = console.error;
  process.env.METABENCH_HOME = join(root, "metabench");
  process.env.HOME = fakeHome;
  console.log = () => undefined;
  console.error = () => undefined;
  try {
    await main(["node", "metabench", "harness", "create", "--from-local"]);
    assert.equal(loadUserHarnessSync("claude-code-local")?.manifest.type, "claude-code");
    assert.equal(loadUserHarnessSync("codex-local")?.manifest.type, "codex");
  } finally {
    console.log = priorLog;
    console.error = priorError;
    if (priorMetabenchHome === undefined) delete process.env.METABENCH_HOME;
    else process.env.METABENCH_HOME = priorMetabenchHome;
    if (priorHome === undefined) delete process.env.HOME;
    else process.env.HOME = priorHome;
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
      () => createUserHarnessProfile({ env: { METABENCH_HOME: root }, name: "omx-codex", type: "codex" }),
      /conflicts with a built-in harness/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("user harness profile: instruction-only profiles do not create a runtime home template", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-user-harness-instructions-"));
  const agents = join(root, "AGENTS.md");
  await writeFile(agents, "Use only profile instructions.\n", "utf8");
  try {
    const profile = await createUserHarnessProfile({
      env: { METABENCH_HOME: join(root, "home") },
      name: "codex-instructions",
      type: "codex",
      agentsMd: agents,
    });
    assert.equal(profile.manifest.homeDir, undefined);
    assert.equal(profile.manifest.instructions?.agentsMd, "AGENTS.md");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("user harness profile: resources field can define home and instruction files", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-user-harness-resources-"));
  const metabenchHome = join(root, "home");
  const profileDir = join(metabenchHome, "harnesses", "codex-resources");
  const resourceDir = join(profileDir, ".claude");
  const priorHome = process.env.METABENCH_HOME;
  await mkdir(resourceDir, { recursive: true });
  await writeFile(join(resourceDir, "AGENTS.md"), "Use resource agents.\n", "utf8");
  await writeFile(join(resourceDir, "auth.json"), "{}\n", "utf8");
  await writeFile(
    join(profileDir, "harness.json"),
    JSON.stringify(
      {
        schema: "metabench/harness/v1",
        name: "codex-resources",
        type: "codex",
        resources: {
          homeDir: ".claude",
          instructions: {
            agentsMd: ".claude/AGENTS.md",
          },
          files: [".claude/AGENTS.md", ".claude/auth.json"],
        },
      },
      null,
      2,
    ) + "\n",
    "utf8",
  );

  try {
    process.env.METABENCH_HOME = metabenchHome;
    const loaded = loadUserHarnessSync("codex-resources");
    assert.equal(loaded?.manifest.resources?.homeDir, ".claude");
    const adapter = getAdapter("codex-resources") as unknown as {
      opts: { homeTemplateDir?: string; instructions?: string };
    };
    assert.equal(adapter.opts.homeTemplateDir, resourceDir);
    assert.match(adapter.opts.instructions ?? "", /Use resource agents/);
    assert.ok(defaultAllowFor("codex-resources", {}).includes("chatgpt.com"));
  } finally {
    if (priorHome === undefined) delete process.env.METABENCH_HOME;
    else process.env.METABENCH_HOME = priorHome;
    await rm(root, { recursive: true, force: true });
  }
});

test("omx-codex built-in harness is a Codex bundle with oh-my-codex installed", async () => {
  const profileDir = join(process.cwd(), "harnesses", "omx-codex");
  const manifest = JSON.parse(await readFile(join(profileDir, "harness.json"), "utf8"));

  assert.equal(manifest.type, "codex");
  assert.equal(manifest.resources?.homeDir, ".codex");
  assert.equal(manifest.resources?.instructions?.agentsMd, ".codex/AGENTS.md");
  assert.ok(manifest.resources?.files?.includes(".codex/skills/oh-my-codex/SKILL.md"));
  assert.equal(manifest.codex?.extensions?.skills?.[0]?.source, ".codex/skills/oh-my-codex");
  assert.match(
    await readFile(join(profileDir, ".codex", "skills", "oh-my-codex", "SKILL.md"), "utf8"),
    /name: oh-my-codex/,
  );
  await assert.rejects(readFile(join(profileDir, ".claude", "AGENTS.md"), "utf8"), /ENOENT/);

  const root = await mkdtemp(join(tmpdir(), "metabench-omx-codex-builtin-"));
  const priorHome = process.env.METABENCH_HOME;
  const metabenchHome = join(root, "home");
  const installedProfileDir = join(metabenchHome, "harnesses", "omx-codex");
  await mkdir(join(metabenchHome, "harnesses"), { recursive: true });
  await cp(profileDir, installedProfileDir, { recursive: true });
  try {
    process.env.METABENCH_HOME = metabenchHome;
    const adapter = getAdapter("omx-codex") as unknown as {
      opts: { homeTemplateDir?: string; extensions?: { skills?: { source: string }[] } };
    };
    assert.equal(adapter.opts.homeTemplateDir, join(installedProfileDir, ".codex"));
    assert.equal(
      adapter.opts.extensions?.skills?.[0]?.source,
      join(installedProfileDir, ".codex", "skills", "oh-my-codex"),
    );
  } finally {
    if (priorHome === undefined) delete process.env.METABENCH_HOME;
    else process.env.METABENCH_HOME = priorHome;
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
      marketplaces: ["./marketplace", "foo/bar"],
    });
    assert.deepEqual(profile.manifest.codex?.extensions?.marketplaces, [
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

test("user harness profile: claude config templates are copied to runtime homes without plugins", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-user-harness-claude-template-"));
  const localClaude = join(root, ".claude");
  const priorHome = process.env.METABENCH_HOME;
  await mkdir(localClaude, { recursive: true });
  await writeFile(join(localClaude, ".credentials.json"), "{}\n", "utf8");
  try {
    process.env.METABENCH_HOME = join(root, "home");
    const profile = await createUserHarnessProfile({
      name: "claude-local",
      type: "claude-code",
      fromLocal: localClaude,
    });
    const adapter = getAdapter("claude-local") as unknown as {
      ensureSetup(containerize: boolean): Promise<void>;
      pluginConfigDir?: string;
      opts: { configTemplateDir?: string };
    };
    assert.equal(adapter.opts.configTemplateDir, join(profile.profileDir, "home"));
    await adapter.ensureSetup(false);
    assert.ok(adapter.pluginConfigDir);
    assert.notEqual(adapter.pluginConfigDir, join(profile.profileDir, "home"));
    assert.equal(await readFile(join(adapter.pluginConfigDir!, ".credentials.json"), "utf8"), "{}\n");
  } finally {
    if (priorHome === undefined) delete process.env.METABENCH_HOME;
    else process.env.METABENCH_HOME = priorHome;
    await rm(root, { recursive: true, force: true });
  }
});
