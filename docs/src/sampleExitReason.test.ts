import assert from "node:assert/strict";
import { test } from "node:test";
import { sampleExitReason } from "./sampleExitReason.ts";

test("provider refusals are model_refusal, not a scored 0%", () => {
  assert.equal(
    sampleExitReason(0, ["Fable 5 safeguards refused RandomX as cyber; no files changed and grading was skipped"]),
    "model_refusal",
  );
});

test("runs cut early or skipped by the operator are infra_error", () => {
  assert.equal(sampleExitReason(0, ["cut early alongside cn0; grading skipped"]), "infra_error");
  assert.equal(sampleExitReason(0, ["skipped alongside the CryptoNight cuts to bound the session"]), "infra_error");
});

test("graded failures stay scored agent errors; clean passes succeed", () => {
  // Running long and then being stopped is the agent running out of clock.
  assert.equal(sampleExitReason(0, ["GLM 5.2 looped for ~2h; the run was cut and grading was skipped"]), "agent_error");
  assert.equal(sampleExitReason(0, ["K3 composed digests diverged; graded 0/10"]), "agent_error");
  assert.equal(sampleExitReason(79.4, []), "agent_error");
  assert.equal(sampleExitReason(100, []), "success");
});
