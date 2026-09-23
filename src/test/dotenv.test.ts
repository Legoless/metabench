import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadDotenv, parseDotenv } from "../util/dotenv.js";

test("parseDotenv: keys, comments, blank lines, export prefix", () => {
  const env = parseDotenv(
    ["# a comment", "", "OPENAI_API_KEY=sk-123", "export ANTHROPIC_API_KEY=tok-abc", "  # indented comment"].join("\n"),
  );
  assert.deepEqual(env, { OPENAI_API_KEY: "sk-123", ANTHROPIC_API_KEY: "tok-abc" });
});

test("parseDotenv: quotes (double unescape, single literal) and inline comments", () => {
  const env = parseDotenv(
    [
      'DQ="line1\\nline2"',
      "SQ='raw $NOT expanded'",
      "BARE=value # trailing comment",
      'HASHQUOTED="a # b"',
      "EMPTY=",
    ].join("\n"),
  );
  assert.equal(env.DQ, "line1\nline2");
  assert.equal(env.SQ, "raw $NOT expanded");
  assert.equal(env.BARE, "value");
  assert.equal(env.HASHQUOTED, "a # b");
  assert.equal(env.EMPTY, "");
});

test("parseDotenv: an inline comment is never part of the value", () => {
  const env = parseDotenv(
    [
      'DQ="sk-123" # prod key',
      "SQ='sk-456'   # staging key",
      "EMPTY=   # `claude setup-token`",
      "BARE=value # c",
      "NOSPACE=val#ue",
      'ESCAPED="a\\" # b" # c',
    ].join("\n"),
  );
  assert.equal(env.DQ, "sk-123");
  assert.equal(env.SQ, "sk-456");
  assert.equal(env.EMPTY, "");
  assert.equal(env.BARE, "value");
  assert.equal(env.NOSPACE, "val#ue");
  assert.equal(env.ESCAPED, 'a" # b');
});

test("parseDotenv: an unescaped inner quote still unwraps the outer quote pair", () => {
  const env = parseDotenv(['JSON="{"k":"v"}"', "APOS='it's'"].join("\n"));
  assert.equal(env.JSON, '{"k":"v"}');
  assert.equal(env.APOS, "it's");
});

test("parseDotenv: ignores malformed keys and lines without =", () => {
  const env = parseDotenv(["NOEQUALS", "1BAD=x", "good_KEY=y", "=novalue"].join("\n"));
  assert.deepEqual(env, { good_KEY: "y" });
});

test("loadDotenv: fills unset vars, never overrides an exported one; missing file is a no-op", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mb-dotenv-"));
  await writeFile(join(dir, ".env"), "MB_TEST_FRESH=from-dotenv\nMB_TEST_EXPORTED=from-dotenv\n", "utf8");

  delete process.env.MB_TEST_FRESH;
  process.env.MB_TEST_EXPORTED = "from-shell";
  try {
    const res = loadDotenv({ cwd: dir });
    assert.equal(process.env.MB_TEST_FRESH, "from-dotenv"); // unset → filled
    assert.equal(process.env.MB_TEST_EXPORTED, "from-shell"); // already set → kept
    assert.deepEqual(res.applied, ["MB_TEST_FRESH"]);
    assert.ok(res.path && res.path.endsWith(".env"));

    // missing file → no throw, nothing applied
    const missing = loadDotenv({ cwd: join(dir, "nope") });
    assert.deepEqual(missing.applied, []);
  } finally {
    delete process.env.MB_TEST_FRESH;
    delete process.env.MB_TEST_EXPORTED;
  }
});
