import { test } from "node:test";
import assert from "node:assert/strict";
import {
  HARNESS_DOCKERFILES,
  harnessImageKeyMaybe,
  parseVersionLine,
  type HarnessImageKey,
} from "../adapters/harness-images.js";

// The composed agent image LAYERS the CLI onto the benchmark's agent-stage image
// (BASE_IMAGE), so these are the invariants that keep the agent container equal to
// the judge container except for the CLI layer.
const PKG: Record<HarnessImageKey, string> = {
  "claude-code": "@anthropic-ai/claude-code",
  codex: "@openai/codex",
  opencode: "opencode-ai",
};

for (const key of Object.keys(PKG) as HarnessImageKey[]) {
  test(`${key} composed Dockerfile layers the CLI onto the benchmark base image`, () => {
    const df = HARNESS_DOCKERFILES[key];
    // Composed FROM the benchmark's agent-stage image, not a fixed generic base.
    assert.match(df, /^# syntax=docker\/dockerfile:1/);
    assert.match(df, /ARG BASE_IMAGE=/);
    assert.match(df, /FROM \$\{BASE_IMAGE\}/);
    // The CLI is installed as a thin overlay layer, version pinnable via build-arg.
    assert.ok(
      df.includes(`npm i -g ${PKG[key]}@\${CLI_VERSION}`),
      `expected npm global install of ${PKG[key]} pinned to CLI_VERSION`,
    );
    assert.match(df, /WORKDIR \/workspace/);
  });

  test(`${key} composed Dockerfile bootstraps node only when the base lacks it`, () => {
    const df = HARNESS_DOCKERFILES[key];
    // Node is installed conditionally so benchmark images that already ship it are
    // reused as-is; a non-apt base fails the build with an actionable message.
    assert.match(df, /command -v node/);
    assert.match(df, /deb\.nodesource\.com/);
    assert.match(df, /command -v apt-get/);
    assert.match(df, /composed agent image needs an apt-based benchmark base image/);
  });
}

test("harnessImageKeyMaybe maps harness names and variants to an image key", () => {
  assert.equal(harnessImageKeyMaybe("claude-code"), "claude-code");
  assert.equal(harnessImageKeyMaybe("claude-code-ruflo"), "claude-code");
  assert.equal(harnessImageKeyMaybe("codex"), "codex");
  assert.equal(harnessImageKeyMaybe("opencode"), "opencode");
  assert.equal(harnessImageKeyMaybe("echo"), undefined);
  assert.equal(harnessImageKeyMaybe("nope"), undefined);
});

test("parseVersionLine falls back to a stable label per harness", () => {
  assert.equal(parseVersionLine("claude-code", ""), "claude-code-cli (version unknown)");
  assert.equal(parseVersionLine("codex", ""), "codex-cli (version unknown)");
  assert.equal(parseVersionLine("opencode", ""), "opencode (version unknown)");
  assert.equal(parseVersionLine("claude-code", "1.2.3\n"), "1.2.3");
});
