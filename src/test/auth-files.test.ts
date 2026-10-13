import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { copyStandardAuthFile, standardAuthFileCandidates } from "../adapters/auth-files.js";

test("standardAuthFileCandidates honors standard home overrides", () => {
  const env = {
    HOME: "/home/tester",
    CODEX_HOME: "~/codex-home",
    CLAUDE_CONFIG_DIR: "~/claude-home",
    XDG_DATA_HOME: "~/xdg-data",
  };
  assert.equal(standardAuthFileCandidates("codex", env)[0]?.source, "/home/tester/codex-home/auth.json");
  assert.deepEqual(standardAuthFileCandidates("claude-code", env), [{
    source: "/home/tester/claude-home/.credentials.json",
    destination: ".credentials.json",
  }]);
  assert.deepEqual(standardAuthFileCandidates("opencode", env)[0], {
    source: "/home/tester/xdg-data/opencode/auth.json",
    destination: join("data", "opencode", "auth.json"),
  });
  // Muse Code keeps auth.json in its XDG config root, laid out as config/muse in the isolated home.
  assert.deepEqual(standardAuthFileCandidates("musecode", { HOME: "/home/tester" }), [{
    source: "/home/tester/.config/muse/auth.json",
    destination: join("config", "muse", "auth.json"),
  }]);
  assert.equal(
    standardAuthFileCandidates("musecode", { ...env, XDG_CONFIG_HOME: "~/xdg-config" })[0]?.source,
    "/home/tester/xdg-config/muse/auth.json",
  );
  assert.equal(
    standardAuthFileCandidates("musecode", { ...env, METABENCH_MUSECODE_HOME: "~/muse-root" })[0]?.source,
    "/home/tester/muse-root/auth.json",
  );
  // agy reads only its OAuth token file from the app data dir, laid out under the isolated $HOME.
  assert.deepEqual(standardAuthFileCandidates("antigravity", { HOME: "/home/tester" }), [{
    source: "/home/tester/.gemini/antigravity-cli/antigravity-oauth-token",
    destination: join(".gemini", "antigravity-cli", "antigravity-oauth-token"),
  }]);
  assert.equal(
    standardAuthFileCandidates("antigravity", { ...env, METABENCH_ANTIGRAVITY_HOME: "~/agy-data" })[0]?.source,
    "/home/tester/agy-data/antigravity-oauth-token",
  );
});

test("copyStandardAuthFile copies only the credential artifact with mode 0600", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-auth-files-"));
  const home = join(root, "home");
  const fixtures = [
    {
      harness: "codex" as const,
      source: join(home, ".codex", "auth.json"),
      destination: "auth.json",
    },
    {
      harness: "claude-code" as const,
      source: join(home, ".claude", ".credentials.json"),
      destination: ".credentials.json",
    },
    {
      harness: "opencode" as const,
      source: join(home, ".local", "share", "opencode", "auth.json"),
      destination: join("data", "opencode", "auth.json"),
    },
    {
      harness: "musecode" as const,
      source: join(home, ".config", "muse", "auth.json"),
      destination: join("config", "muse", "auth.json"),
    },
    {
      harness: "antigravity" as const,
      source: join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token"),
      destination: join(".gemini", "antigravity-cli", "antigravity-oauth-token"),
    },
  ];
  try {
    for (const fixture of fixtures) {
      await mkdir(join(fixture.source, ".."), { recursive: true });
      await writeFile(fixture.source, `{"harness":"${fixture.harness}"}\n`, "utf8");
      const isolated = join(root, `isolated-${fixture.harness}`);
      assert.equal(await copyStandardAuthFile(fixture.harness, isolated, { HOME: home }), true);
      const copied = join(isolated, fixture.destination);
      assert.equal(await readFile(copied, "utf8"), `{"harness":"${fixture.harness}"}\n`);
      assert.equal((await stat(copied)).mode & 0o777, 0o600);
    }
    assert.equal(await copyStandardAuthFile("codex", join(root, "missing"), { HOME: join(root, "none") }), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("copyStandardAuthFile falls back to the macOS Keychain for a file-less claude-code login", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-auth-keychain-"));
  const env = { HOME: join(root, "no-such-home") };
  const blob = '{"claudeAiOauth":{"accessToken":"kc-fixture"}}';
  try {
    const isolated = join(root, "isolated");
    assert.equal(
      await copyStandardAuthFile("claude-code", isolated, env, {
        platform: "darwin",
        readKeychain: async () => blob,
      }),
      true,
    );
    const written = join(isolated, ".credentials.json");
    assert.equal(await readFile(written, "utf8"), `${blob}\n`);
    assert.equal((await stat(written)).mode & 0o777, 0o600);

    // A real credential file still wins: the Keychain is only consulted when the
    // file-copy path finds nothing.
    const fileHome = join(root, "file-home");
    await mkdir(join(fileHome, ".claude"), { recursive: true });
    await writeFile(join(fileHome, ".claude", ".credentials.json"), '{"from":"file"}\n', "utf8");
    const preferFile = join(root, "isolated-file");
    assert.equal(
      await copyStandardAuthFile("claude-code", preferFile, { HOME: fileHome }, {
        platform: "darwin",
        readKeychain: async () => assert.fail("Keychain must not be read when a credential file exists"),
      }),
      true,
    );
    assert.equal(await readFile(join(preferFile, ".credentials.json"), "utf8"), '{"from":"file"}\n');

    // Absent Keychain item, non-darwin platform, and other harnesses all decline.
    assert.equal(
      await copyStandardAuthFile("claude-code", join(root, "empty"), env, {
        platform: "darwin",
        readKeychain: async () => undefined,
      }),
      false,
    );
    assert.equal(
      await copyStandardAuthFile("claude-code", join(root, "linux"), env, {
        platform: "linux",
        readKeychain: async () => assert.fail("Keychain must not be read off darwin"),
      }),
      false,
    );
    assert.equal(
      await copyStandardAuthFile("codex", join(root, "codex"), env, {
        platform: "darwin",
        readKeychain: async () => assert.fail("Keychain is claude-code only"),
      }),
      false,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
