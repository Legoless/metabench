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
