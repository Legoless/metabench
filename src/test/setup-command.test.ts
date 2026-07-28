import { after, test } from "node:test";
import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  buildSetupDockerArgs,
  runSetupCommand,
  stageLocalMarketplaces,
  type SetupCommandSpec,
} from "../adapters/setup-command.js";
import type { ExecOptions, ExecResult } from "../util/exec.js";

const cleanupJournalDir = await mkdtemp(join(tmpdir(), "metabench-cleanup-setup-test-"));
process.env.METABENCH_CLEANUP_JOURNAL_DIR = cleanupJournalDir;
after(async () => {
  delete process.env.METABENCH_CLEANUP_JOURNAL_DIR;
  await rm(cleanupJournalDir, { recursive: true, force: true });
});

function result(overrides: Partial<ExecResult> = {}): ExecResult {
  return {
    exitCode: 0,
    signal: null,
    stdout: "",
    stderr: "",
    timedOut: false,
    wallClockMs: 1,
    ...overrides,
  };
}

function spec(overrides: Partial<SetupCommandSpec> = {}): SetupCommandSpec {
  return {
    hostBin: "/host/bin/codex",
    containerBin: "codex",
    args: ["plugin", "list", "--json"],
    home: { hostDir: "/host/setup-seed", containerDir: "/harness-home" },
    env: { CODEX_HOME: "/harness-home" },
    secretEnv: { OPENAI_API_KEY: "setup-secret" },
    image: { ref: "metabench-agent-codex:test", id: "sha256:test" },
    timeoutMs: 30_000,
    ...overrides,
  };
}

function flagValues(argv: string[], flag: string): string[] {
  const out: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === flag) out.push(argv[index + 1]!);
  }
  return out;
}

test("buildSetupDockerArgs bypasses the image entrypoint and exposes only the owned seed home", () => {
  const argv = buildSetupDockerArgs(spec(), "metabench-setup-fixed", "/tmp/setup.env");

  assert.deepEqual(argv.slice(0, 7), [
    "run", "-i", "--name", "metabench-setup-fixed", "--entrypoint", "codex", "--env-file",
  ]);
  assert.equal(flagValues(argv, "--env-file")[0], "/tmp/setup.env");
  if (typeof process.getuid === "function" && process.getuid() !== 0) {
    assert.equal(flagValues(argv, "--user")[0], `${process.getuid()}:${process.getgid!()}`);
  }
  assert.deepEqual(flagValues(argv, "-v"), ["/host/setup-seed:/harness-home:rw"]);
  assert.equal(flagValues(argv, "-w")[0], "/harness-home");
  assert.deepEqual(flagValues(argv, "-e"), ["HOME=/harness-home", "CODEX_HOME=/harness-home"]);
  assert.ok(!argv.some((arg) => arg.includes("workspace")));
  assert.ok(!argv.some((arg) => arg.includes("setup-secret")));
  assert.deepEqual(argv.slice(-4), ["metabench-agent-codex:test", "plugin", "list", "--json"]);
});

test("buildSetupDockerArgs rejects credential-bearing values without echoing them", () => {
  const literal = "fake-setup-credential";
  const recognizable = "sk-proj-abcdefghijklmno";
  const unsafe: { args?: string[]; env?: Record<string, string>; secretEnv?: Record<string, string>; hidden: string }[] = [
    {
      args: ["plugin", "marketplace", "add", `https://user:${literal}@example.test/plugins.git`],
      hidden: `https://user:${literal}@example.test/plugins.git`,
    },
    {
      args: ["plugin", "marketplace", "add", "https://example.test/plugins.git?ref=v1"],
      hidden: "https://example.test/plugins.git?ref=v1",
    },
    {
      args: ["plugin", `git+https://user:${literal}@example.test/plugin.git`],
      hidden: `git+https://user:${literal}@example.test/plugin.git`,
    },
    {
      args: ["mcp", "add", "svc", "--token", literal],
      hidden: literal,
    },
    {
      args: ["mcp", "add", "svc", `--api-key=${literal}`],
      hidden: literal,
    },
    {
      args: ["mcp", "add", "svc", `X-Api-Key: ${literal}`],
      hidden: literal,
    },
    {
      args: ["mcp", "add", "svc", "--header", JSON.stringify({ Authorization: literal })],
      hidden: literal,
    },
    {
      args: ["mcp", "add", "svc", `Bearer ${literal}`],
      hidden: literal,
    },
    {
      args: ["plugin", recognizable],
      hidden: recognizable,
    },
    {
      args: ["plugin", `prefix-${literal}-suffix`],
      secretEnv: { SERVICE_TOKEN: literal },
      hidden: literal,
    },
    {
      env: { OPENAI_API_KEY: literal },
      hidden: literal,
    },
    {
      env: { PUBLIC_SETTING: `prefix-${literal}` },
      secretEnv: { SERVICE_TOKEN: literal },
      hidden: literal,
    },
    {
      args: ["plugin", "https://example.test/plugins.git#access_token=fragment-secret"],
      hidden: "https://example.test/plugins.git#access_token=fragment-secret",
    },
    {
      args: ["plugin", "https://example.test/plugins.git#ref=v1&access_token=fragment-secret"],
      hidden: "https://example.test/plugins.git#ref=v1&access_token=fragment-secret",
    },
    {
      args: ["plugin", "https://example.test/plugins.git#ref=v1&signature=fragment-signature"],
      hidden: "https://example.test/plugins.git#ref=v1&signature=fragment-signature",
    },
    {
      args: ["plugin", `https://example.test/plugins.git#${recognizable}`],
      hidden: recognizable,
    },
  ];

  for (const entry of unsafe) {
    assert.throws(
      () => buildSetupDockerArgs(spec({
        ...(entry.args ? { args: entry.args } : {}),
        ...(entry.env ? { env: entry.env } : {}),
        ...(entry.secretEnv ? { secretEnv: entry.secretEnv } : {}),
      }), "metabench-setup-fixed", "/tmp/setup.env"),
      (error: unknown) => {
        assert.match((error as Error).message, /literal credentials/);
        assert.equal((error as Error).message.includes(entry.hidden), false);
        return true;
      },
    );
  }
});

test("buildSetupDockerArgs preserves clean URLs, pinned refs, and environment references", () => {
  const safeArgs = [
    ["plugin", "marketplace", "add", "https://github.com/acme/plugins.git#v4.15.1"],
    ["plugin", "git+https://github.com/acme/plugin.git#8f31c2a"],
    [
      "mcp", "add", "remote", "--url", "https://mcp.example.test/service#v1",
      "--bearer-token-env-var", "SERVICE_TOKEN",
    ],
    ["mcp", "add", "svc", "-e", "API_KEY=${SERVICE_API_KEY}", "--", "node", "server.js"],
    ["mcp", "add", "svc", "--header=API_KEY=${SERVICE_API_KEY}"],
    ["mcp", "add", "svc", "--token", "${SERVICE_TOKEN}"],
    ["mcp", "add", "svc", "--api-key=${SERVICE_API_KEY}", "--max-output-tokens", "100"],
    ["mcp", "add", "svc", "--settings", JSON.stringify({ mode: "safe" })],
    ["plugin", "https://example.test/plugins.git#feature-token-fix"],
  ];

  for (const args of safeArgs) {
    const argv = buildSetupDockerArgs(spec({
      args,
      env: { CODEX_HOME: "/harness-home", MAX_OUTPUT_TOKENS: "100" },
    }), "metabench-setup-fixed", "/tmp/setup.env");
    assert.deepEqual(argv.slice(-args.length), args);
  }
});

test("buildSetupDockerArgs ignores non-secret auth mode values when scanning argv", () => {
  const args = ["plugin", "marketplace", "add", "https://github.com/acme/plugins.git#v4.15.1"];
  const argv = buildSetupDockerArgs(spec({
    args,
    secretEnv: {
      CLAUDE_CODE_USE_BEDROCK: "1",
      CLAUDE_CODE_USE_VERTEX: "0",
    },
  }), "metabench-setup-fixed", "/tmp/setup.env");

  assert.deepEqual(argv.slice(-args.length), args);
  assert.equal(argv.includes("CLAUDE_CODE_USE_BEDROCK=1"), false);
  assert.equal(argv.includes("CLAUDE_CODE_USE_VERTEX=0"), false);
});

test("buildSetupDockerArgs permits Codex login flags only when the credential is piped on stdin", () => {
  for (const flag of ["--with-api-key", "--with-access-token"]) {
    const input = "stdin-login-credential";
    const argv = buildSetupDockerArgs(spec({
      args: ["login", flag],
      input,
    }), "metabench-setup-fixed", "/tmp/setup.env");
    assert.deepEqual(argv.slice(-3), ["metabench-agent-codex:test", "login", flag]);
    assert.equal(argv.includes(input), false);

    assert.throws(
      () => buildSetupDockerArgs(spec({ args: ["login", flag], input: undefined }), "metabench-setup-fixed", "/tmp/setup.env"),
      /literal credentials/,
    );
  }
});

test("runSetupCommand rejects unsafe argv before host or Docker execution", async () => {
  const literal = "known-setup-secret";
  for (const image of [undefined, spec().image]) {
    let calls = 0;
    await assert.rejects(
      () => runSetupCommand(spec({
        image,
        args: ["mcp", "add", "svc", `--password=${literal}`],
        secretEnv: { SERVICE_PASSWORD: literal },
      }), async () => {
        calls += 1;
        return result();
      }),
      (error: unknown) => {
        assert.match((error as Error).message, /literal credentials/);
        assert.equal((error as Error).message.includes(literal), false);
        return true;
      },
    );
    assert.equal(calls, 0);
  }
});

test("runSetupCommand uses a 0600 env-file, redacts file-backed auth, and always verifies cleanup", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-setup-command-test-"));
  const home = join(root, "seed");
  const auth = join(home, "auth.json");
  await mkdir(home);
  await writeFile(auth, JSON.stringify({ tokens: { access_token: "file-backed-secret" } }), "utf8");
  const rawMarketplace =
    "https://marketplace-user:marketplace-token@example.test/plugins.git?api_key=marketplace-query-token";
  const calls: { command: string; args: string[]; opts?: ExecOptions }[] = [];
  let envFilePath = "";
  try {
    const output = await runSetupCommand(spec({
      home: { hostDir: home, containerDir: "/harness-home" },
      redactions: [rawMarketplace],
      credentialFiles: [auth],
      containerName: "metabench-setup-fixed",
    }), async (command, args, opts) => {
      calls.push({ command, args, opts });
      if (args[0] === "run") {
        envFilePath = flagValues(args, "--env-file")[0]!;
        assert.equal((await stat(envFilePath)).mode & 0o777, 0o600);
        assert.equal(await readFile(envFilePath, "utf8"), "OPENAI_API_KEY=setup-secret\n");
        await writeFile(auth, JSON.stringify({ tokens: { access_token: "refreshed-secret" } }), "utf8");
        return result({ stdout: `${home}\n${rawMarketplace}\nfile-backed-secret\nrefreshed-secret\nsetup-secret` });
      }
      if (args[0] === "ps") return result({ stdout: "other-container\n" });
      return result();
    });

    assert.equal(output.stdout, "[REDACTED]\n[REDACTED]\n[REDACTED]\n[REDACTED]\n[REDACTED]");
    const dockerRun = calls.find((call) => call.args[0] === "run")!;
    assert.equal(dockerRun.command, "docker");
    assert.equal(dockerRun.opts?.inheritEnv, false);
    assert.ok(!dockerRun.args.some((arg) => arg.includes("setup-secret")));
    assert.deepEqual(flagValues(dockerRun.args, "-v"), [`${home}:/harness-home:rw`]);
    assert.equal(calls.filter((call) => call.args[0] === "rm").length, 1);
    assert.equal(calls.filter((call) => call.args[0] === "ps").length, 1);
    await assert.rejects(() => access(envFilePath), /ENOENT/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("runSetupCommand accepts and structurally redacts short non-secret selectors", async () => {
  const output = await runSetupCommand(spec({
    image: undefined,
    redactions: ["a/b"],
  }), async () => result({ stdout: "installed a/b" }));

  assert.equal(output.stdout, `installed ${"[REDACTED]"}`);
});

test("runSetupCommand host fallback gets an exact minimal environment", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-setup-host-test-"));
  const seen: { command?: string; opts?: ExecOptions } = {};
  try {
    const output = await runSetupCommand(spec({
      image: undefined,
      home: { hostDir: root, containerDir: "/unused" },
      env: { CODEX_HOME: root },
    }), async (command, _args, opts) => {
      seen.command = command;
      seen.opts = opts;
      return result({ stderr: `setup-secret ${root}` });
    });
    assert.equal(seen.command, "/host/bin/codex");
    assert.equal(seen.opts?.inheritEnv, false);
    assert.equal(seen.opts?.env?.HOME, root);
    assert.equal(seen.opts?.env?.CODEX_HOME, root);
    assert.equal(seen.opts?.env?.OPENAI_API_KEY, "setup-secret");
    assert.equal(seen.opts?.env?.SSH_AUTH_SOCK, undefined);
    assert.equal(output.stderr, "[REDACTED] [REDACTED]");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("runSetupCommand verifies container removal after a timeout", async () => {
  const calls: string[] = [];
  const output = await runSetupCommand(spec({
    secretEnv: undefined,
    containerName: "metabench-setup-timeout",
  }), async (_command, args) => {
    calls.push(args[0]!);
    if (args[0] === "run") return result({ exitCode: null, timedOut: true });
    if (args[0] === "ps") return result({ stdout: "" });
    return result();
  });
  assert.equal(output.timedOut, true);
  assert.deepEqual(calls, ["run", "rm", "ps"]);
});

test("stageLocalMarketplaces copies local sources under the only mounted home", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-setup-marketplace-test-"));
  const source = join(root, "source");
  const home = join(root, "home");
  try {
    await mkdir(source);
    await mkdir(home);
    await writeFile(join(source, "plugin.json"), "{}\n", "utf8");
    const staged = await stageLocalMarketplaces(
      [source, "https://example.test/remote.git"],
      { hostDir: home, containerDir: "/harness-home" },
    );
    assert.deepEqual(staged, [
      "/harness-home/.metabench-setup/marketplace-1",
      "https://example.test/remote.git",
    ]);
    assert.equal(await readFile(join(home, ".metabench-setup", "marketplace-1", "plugin.json"), "utf8"), "{}\n");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
