import { after, test } from "node:test";
import assert from "node:assert/strict";
import { access, chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  cloneCredentialHome,
  cloneHarnessHome,
  createHarnessHomeSeed,
  credentialFilePath,
} from "../adapters/harness-home.js";
import { SecretRegistry } from "../adapters/secrets.js";

// Credential homes are journaled for hard-kill recovery; keep the test's
// journal out of the shared per-user one.
const cleanupJournalDir = await mkdtemp(join(tmpdir(), "metabench-cleanup-home-test-"));
process.env.METABENCH_CLEANUP_JOURNAL_DIR = cleanupJournalDir;
after(async () => {
  delete process.env.METABENCH_CLEANUP_JOURNAL_DIR;
  await rm(cleanupJournalDir, { recursive: true, force: true });
});

test("operator homes are credential-only inputs and every run gets an isolated clone", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-harness-home-"));
  const operator = join(root, "operator");
  await mkdir(operator, { recursive: true });
  await writeFile(join(operator, "auth.json"), '{"token":"fake-secret-token"}\n', "utf8");
  await writeFile(join(operator, "config.toml"), "host_only = true\n", "utf8");

  const seed = await createHarnessHomeSeed("codex", { sourceHome: operator, env: {} });
  const first = await cloneHarnessHome(seed.path, "codex");
  const second = await cloneHarnessHome(seed.path, "codex");
  try {
    assert.equal(seed.copiedAuth, true);
    assert.equal(await readFile(credentialFilePath("codex", seed.path), "utf8"), '{"token":"fake-secret-token"}\n');
    await assert.rejects(() => access(join(seed.path, "config.toml")));
    assert.equal((await stat(seed.path)).mode & 0o777, 0o700);
    assert.equal((await stat(credentialFilePath("codex", seed.path))).mode & 0o777, 0o600);

    await writeFile(join(first.path, "mutation"), "first repeat", "utf8");
    await assert.rejects(() => access(join(seed.path, "mutation")));
    await assert.rejects(() => access(join(second.path, "mutation")));
    assert.notEqual(first.path, second.path);
    assert.equal(await readFile(join(operator, "config.toml"), "utf8"), "host_only = true\n");
  } finally {
    await first.cleanup();
    await second.cleanup();
    await seed.cleanup();
    await rm(root, { recursive: true, force: true });
  }
});

test("credential clones register both auth values and their host path for redaction", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-harness-home-redaction-"));
  const seed = await createHarnessHomeSeed("codex", { sourceHome: root, copyAuth: false });
  await writeFile(credentialFilePath("codex", seed.path), '{"token":"fake-clone-secret"}\n', "utf8");
  const secrets = new SecretRegistry();
  const lease = await cloneCredentialHome(seed.path, "codex", "codex", secrets);
  try {
    assert.equal(secrets.redact(`home=${lease.path} token=fake-clone-secret`), "home=[REDACTED] token=[REDACTED]");
  } finally {
    await lease.cleanup();
    await seed.cleanup();
    await rm(root, { recursive: true, force: true });
  }
});

test("credential clone cleanup registers CLI-refreshed auth before deleting the home", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-harness-home-refresh-"));
  const seed = await createHarnessHomeSeed("codex", { sourceHome: root, copyAuth: false });
  await writeFile(credentialFilePath("codex", seed.path), '{"token":"initial-clone-secret"}\n', "utf8");
  const secrets = new SecretRegistry();
  const lease = await cloneCredentialHome(seed.path, "codex", "codex", secrets);
  try {
    await writeFile(
      credentialFilePath("codex", lease.path),
      '{"token":"refreshed-clone-secret"}\n',
      "utf8",
    );
    await lease.cleanup();
    assert.equal(
      secrets.redact("token=refreshed-clone-secret"),
      "token=[REDACTED]",
    );
    await assert.rejects(() => access(lease.path), /ENOENT/);
  } finally {
    await lease.cleanup().catch(() => undefined);
    await seed.cleanup();
    await rm(root, { recursive: true, force: true });
  }
});

test("credential-home cleanup removes CLI-created unreadable directories", async () => {
  const seed = await createHarnessHomeSeed("codex", { copyAuth: false });
  const locked = join(seed.path, "locked");
  await mkdir(locked);
  await writeFile(join(locked, "state"), "temporary\n", "utf8");
  await chmod(locked, 0o000);
  await seed.cleanup();
  await assert.rejects(() => access(seed.path), /ENOENT/);
});
