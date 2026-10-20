import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, readlink, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import {
  REDACTED,
  SecretRegistry,
  createSecretRedactingTransform,
  registerCredentialFile,
  sanitizeDirectory,
} from "../adapters/secrets.js";

test("SecretRegistry redacts exact values longest-first across nested values", () => {
  const secrets = new SecretRegistry(["token-secret-value", "token-secret-value-long", ""]);
  assert.equal(
    secrets.redact("a token-secret-value-long and token-secret-value"),
    `a ${REDACTED} and ${REDACTED}`,
  );
  assert.deepEqual(
    secrets.redactValue({ message: "token-secret-value-long", nested: ["safe", "token-secret-value"] }),
    { message: REDACTED, nested: ["safe", REDACTED] },
  );
  assert.deepEqual(secrets.redactValue({ details: { "token-secret-value": 1 } }), { details: { [REDACTED]: 1 } });
});

test("short or trivially common raw secrets are rejected without echoing them", () => {
  for (const value of ["tiny", "123456789012", "aaaaaaaaaaaa"]) {
    assert.throws(
      () => new SecretRegistry([value]),
      (error: unknown) => {
        assert.match((error as Error).message, /cannot be safely scrubbed/);
        assert.equal((error as Error).message.includes(value), false);
        return true;
      },
    );
  }

  const structured = new SecretRegistry();
  structured.addStructured("1");
  assert.equal(structured.redact('{"message":"1"}'), `{"message":"${REDACTED}"}`);
  assert.equal(structured.redactBuffer(Buffer.from('{"completion":1}')).toString(), '{"completion":1}');
});

test("stream redaction catches a secret split across arbitrary chunks", async () => {
  const secrets = new SecretRegistry(["split-secret-value"]);
  const transform = createSecretRedactingTransform(secrets);
  let output = "";
  transform.on("data", (chunk: Buffer) => { output += chunk.toString("utf8"); });
  transform.write("before split-se");
  transform.write("cret-val");
  transform.end("ue after");
  await once(transform, "end");
  assert.equal(output, `before ${REDACTED} after`);
});

test("credential files register scalar secrets and exact file content", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-secret-file-"));
  const path = join(root, "auth.json");
  const raw = '{"auth_mode":"oauth","feature":1,"account":"acct-12345678","tokens":{"access_token":"fake-secret-token","account_id":"acct-87654321"}}\n';
  try {
    await writeFile(path, raw, "utf8");
    const secrets = new SecretRegistry();
    await registerCredentialFile(secrets, path);
    assert.equal(secrets.redact("token=fake-secret-token"), `token=${REDACTED}`);
    assert.equal(
      secrets.redact("oauth answer1.txt acct-12345678 acct-87654321"),
      "oauth answer1.txt acct-12345678 acct-87654321",
      "credential metadata must not become substring redaction needles",
    );
    assert.equal(secrets.redact(raw), REDACTED);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("OAuth token files keep the token_type label as metadata", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-secret-oauth-"));
  const path = join(root, "antigravity-oauth-token");
  // The Antigravity CLI token shape: every value under "token" is sensitive except
  // the short "Bearer" label, which cannot be scrubbed as a raw secret.
  const raw = JSON.stringify({
    token: {
      access_token: "fake-access-token-value",
      token_type: "Bearer",
      refresh_token: "1//fake-refresh-token-value",
      expiry: "2026-10-13T19:39:00.123456+02:00",
    },
    auth_method: "consumer",
    id_token: "fake.id-token.value",
  });
  try {
    await writeFile(path, raw, "utf8");
    const secrets = new SecretRegistry();
    await registerCredentialFile(secrets, path);
    assert.equal(
      secrets.redact("Bearer fake-access-token-value 1//fake-refresh-token-value fake.id-token.value consumer"),
      `Bearer ${REDACTED} ${REDACTED} ${REDACTED} consumer`,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("credential registration refuses symlinks instead of reading outside the owned home", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-secret-symlink-"));
  const target = join(root, "outside.json");
  const link = join(root, "auth.json");
  try {
    await writeFile(target, '{"access_token":"must-not-be-read"}\n', "utf8");
    await symlink(target, link);
    const secrets = new SecretRegistry();
    await assert.rejects(() => registerCredentialFile(secrets, link), /regular file/);
    assert.equal(secrets.values.length, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("sanitizeDirectory removes exact secret bytes from persisted files", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-secret-tree-"));
  const path = join(root, "artifact.log");
  try {
    await writeFile(path, Buffer.from("prefix fake-secret-token suffix", "utf8"));
    await sanitizeDirectory(root, new SecretRegistry(["fake-secret-token"]));
    const persisted = await readFile(path, "utf8");
    assert.equal(persisted, `prefix ${REDACTED} suffix`);
    assert.equal(persisted.includes("fake-secret-token"), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("sanitizeDirectory preserves only explicitly owned canonical result JSON", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-canonical-json-"));
  const runPath = join(root, "run.json");
  const workspace = join(root, "workspace");
  const untrustedRunPath = join(workspace, "run.json");
  const logPath = join(root, "artifact.log");
  const secret = "secret-value-123456";
  try {
    await mkdir(workspace);
    await writeFile(runPath, JSON.stringify({ completion: 1, numeric_id: 123456789012 }) + "\n", "utf8");
    await writeFile(untrustedRunPath, JSON.stringify({ leaked: secret }) + "\n", "utf8");
    await writeFile(logPath, `before ${secret} after`, "utf8");
    await sanitizeDirectory(root, new SecretRegistry([secret]), {
      preserveFiles: [runPath],
    });

    assert.deepEqual(JSON.parse(await readFile(runPath, "utf8")), {
      completion: 1,
      numeric_id: 123456789012,
    });
    assert.deepEqual(JSON.parse(await readFile(untrustedRunPath, "utf8")), {
      leaked: REDACTED,
    });
    assert.equal(await readFile(logPath, "utf8"), `before ${REDACTED} after`);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("sanitizeDirectory scrubs canonical-looking filenames by default", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-untrusted-canonical-json-"));
  const secret = "secret-value-123456";
  try {
    for (const name of ["run.json", "judge.json", "summary.json", "report.json"]) {
      await writeFile(join(root, name), JSON.stringify({ leaked: secret }) + "\n", "utf8");
    }
    await sanitizeDirectory(root, new SecretRegistry([secret]));

    for (const name of ["run.json", "judge.json", "summary.json", "report.json"]) {
      assert.deepEqual(JSON.parse(await readFile(join(root, name), "utf8")), {
        leaked: REDACTED,
      });
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("sanitizeDirectory redacts entry names and keeps symlinks pointed at renamed entries", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-secret-names-"));
  const secret = "fake-secret-token";
  const originalName = `artifact-${secret}.txt`;
  const originalLinkName = `latest-${secret}`;
  try {
    await writeFile(join(root, originalName), "artifact", "utf8");
    await symlink(originalName, join(root, originalLinkName));
    await sanitizeDirectory(root, new SecretRegistry([secret]));

    const names = await readdir(root);
    assert.equal(names.some((name) => name.includes(secret)), false);
    const linkName = names.find((name) => name.startsWith("latest-"));
    assert.ok(linkName);
    const linkPath = join(root, linkName);
    assert.equal((await lstat(linkPath)).isSymbolicLink(), true);
    const target = await readlink(linkPath);
    assert.equal(target.includes(secret), false);
    assert.equal(await readFile(join(root, target), "utf8"), "artifact");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("sanitizeDirectory preserves colliding entries and remaps symlink targets", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-secret-collision-"));
  const secret = "fake-secret-token";
  try {
    await writeFile(join(root, REDACTED), "existing", "utf8");
    await writeFile(join(root, secret), "secret-named", "utf8");
    await symlink(secret, join(root, "latest"));
    await symlink(`../outside-${secret}`, join(root, "outside"));
    await sanitizeDirectory(root, new SecretRegistry([secret]));

    assert.equal(await readFile(join(root, REDACTED), "utf8"), "existing");
    assert.equal(await readFile(join(root, `${REDACTED}-1`), "utf8"), "secret-named");
    assert.equal(await readlink(join(root, "latest")), `${REDACTED}-1`);
    assert.equal(await readlink(join(root, "outside")), `../outside-${REDACTED}`);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("sanitizeDirectory repairs owner access before scrubbing hostile files", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-secret-permissions-"));
  const lockedDir = join(root, "locked");
  const lockedFile = join(lockedDir, "artifact.log");
  const secret = "fake-unreadable-secret";
  try {
    await mkdir(lockedDir);
    await writeFile(lockedFile, `before ${secret} after`, "utf8");
    await chmod(lockedFile, 0o000);
    await chmod(lockedDir, 0o000);

    await sanitizeDirectory(root, new SecretRegistry([secret]));

    assert.equal(await readFile(lockedFile, "utf8"), `before ${REDACTED} after`);
    assert.equal((await stat(lockedDir)).mode & 0o700, 0o700);
    assert.equal((await stat(lockedFile)).mode & 0o600, 0o600);
  } finally {
    await chmod(lockedDir, 0o700).catch(() => undefined);
    await chmod(lockedFile, 0o600).catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

test("sanitizeDirectory repairs directory access even when no secrets are registered", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-empty-secret-permissions-"));
  const lockedDir = join(root, "locked");
  const lockedFile = join(lockedDir, "artifact.log");
  try {
    await mkdir(lockedDir);
    await writeFile(lockedFile, "ordinary output", "utf8");
    await chmod(lockedFile, 0o000);
    await chmod(lockedDir, 0o000);

    await sanitizeDirectory(root, new SecretRegistry());

    assert.equal((await stat(lockedDir)).mode & 0o700, 0o700);
    assert.equal((await stat(lockedFile)).mode & 0o777, 0o000);
  } finally {
    await chmod(lockedDir, 0o700).catch(() => undefined);
    await chmod(lockedFile, 0o600).catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

test("sanitizeDirectory breaks separator-spanning secrets and remaps symlinks", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-secret-path-"));
  const parentName = "alpha-section";
  const childName = "beta-file";
  const parent = join(root, parentName);
  const secret = `${parentName}${sep}${childName}`;
  try {
    await mkdir(parent);
    await writeFile(join(parent, REDACTED), "existing", "utf8");
    await writeFile(join(parent, childName), "secret path", "utf8");
    await symlink(secret, join(root, "latest"));

    await sanitizeDirectory(root, new SecretRegistry([secret]));

    assert.deepEqual((await readdir(parent)).sort(), [REDACTED, `${REDACTED}-1`].sort());
    assert.equal(await readFile(join(parent, `${REDACTED}-1`), "utf8"), "secret path");
    assert.equal(await readlink(join(root, "latest")), join(parentName, `${REDACTED}-1`));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// Judge output is written inside the container, so on Linux it lands owned by
// root and an in-place rewrite fails with EACCES. Sanitization then reported
// "could not sanitize" and deleted the artifact, failing the repeat. The
// containing directory is ours, so redaction must replace the file instead of
// writing through it. A read-only file reproduces the same errno locally.
test("redaction replaces a file it cannot write through", async () => {
  const dir = await mkdtemp(join(tmpdir(), "metabench-redact-ro-"));
  try {
    const secrets = new SecretRegistry();
    secrets.add("fake-judge-secret-token");
    const file = join(dir, "judge.json");
    await writeFile(file, JSON.stringify({ skipped_reason: "fake-judge-secret-token" }), "utf8");
    await chmod(file, 0o444);

    await sanitizeDirectory(dir, secrets);

    const after = await readFile(file, "utf8");
    assert.equal(after.includes("fake-judge-secret-token"), false);
    assert.match(after, /\[REDACTED\]/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("large transcript redaction avoids per-character ConsString heap blowup", async () => {
  const secret = "sk-or-v1-secret-token-value-123456";
  const secrets = new SecretRegistry([secret]);
  const block = "x".repeat(16 * 1024 * 1024);
  const payload = `${block}${secret}${block}`;
  const beforeHeap = process.memoryUsage().heapUsed;
  const redacted = secrets.redact(payload);
  const deltaMb = (process.memoryUsage().heapUsed - beforeHeap) / (1024 * 1024);
  assert.equal(redacted.includes(secret), false);
  assert.equal(redacted.length, block.length * 2 + REDACTED.length);
  // Character-by-character concatenation on 32 MiB allocated >1 GiB of ConsString nodes.
  assert.ok(deltaMb < 200, `expected <200 MiB heap growth, got ${deltaMb.toFixed(1)} MiB`);

  // No-match fast path returns the input reference directly.
  assert.equal(secrets.redact(block), block);
});

