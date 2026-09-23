import { test } from "node:test";
import assert from "node:assert/strict";
import {
  parseCompletionFromText,
  composeHarnessPrompt,
  completionPromptSection,
  completionContractExample,
  type CompletionContract,
} from "../adapters/completion.js";

const CONTRACT: CompletionContract = {
  success: true,
  outputs: ["Sources/Core/Hash.swift"],
};

function fenced(json: string, lang = "json"): string {
  return "```" + lang + "\n" + json + "\n```";
}

test("fenced ```json block parses", () => {
  const text = ["All done! I implemented the hasher.", "", fenced(JSON.stringify(CONTRACT, null, 2)), ""].join("\n");

  const result = parseCompletionFromText(text);
  assert.deepEqual(result.errors, [], "a valid contract must produce no errors");
  assert.deepEqual(result.contract, CONTRACT);
  assert.equal(result.raw, JSON.stringify(CONTRACT, null, 2));
});

test("fenced block without language tag parses", () => {
  const text = ["Done.", "", fenced(JSON.stringify(CONTRACT), ""), ""].join("\n");

  const result = parseCompletionFromText(text);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.contract, CONTRACT);
});

test("language-tagged code fence before the contract still parses", () => {
  // Regression: a ```python (or any language-tagged) block before the contract
  // used to mis-pair the fences so the trailing ```json contract was dropped
  // and the run spuriously failed as agent_error.
  const text = [
    "Here is the one-line fix:",
    fenced("cright[-right.shape[0]:, -right.shape[1]:] = right", "python"),
    "Verification passed. Contract:",
    fenced(JSON.stringify(CONTRACT, null, 2)),
  ].join("\n\n");

  const result = parseCompletionFromText(text);
  assert.deepEqual(result.errors, [], "a code fence before the contract must not break parsing");
  assert.deepEqual(result.contract, CONTRACT);
});

test("whole-message bare JSON parses", () => {
  const text = "  " + JSON.stringify(CONTRACT, null, 2) + "\n";

  const result = parseCompletionFromText(text);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.contract, CONTRACT);
  assert.equal(result.raw, JSON.stringify(CONTRACT, null, 2).trim());
});

test("multiple JSON blocks: LAST valid contract wins", () => {
  const first: CompletionContract = { success: true, outputs: ["First.swift"] };
  const last: CompletionContract = { success: true, outputs: ["last.rb"] };
  const text = [
    "Here is an intermediate contract:",
    fenced(JSON.stringify(first, null, 2)),
    "But the final one is:",
    fenced(JSON.stringify(last, null, 2)),
  ].join("\n\n");

  const result = parseCompletionFromText(text);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.contract, last, "the last valid contract block must win");
  assert.equal(result.raw, JSON.stringify(last, null, 2));
});

test("failure contract parses with error and empty outputs", () => {
  const contract: CompletionContract = {
    success: false,
    error: "could not complete",
    outputs: [],
  };

  const result = parseCompletionFromText(fenced(JSON.stringify(contract, null, 2)));
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.contract, contract);
});

test("garbage text: errors include 'no JSON block found'", () => {
  const result = parseCompletionFromText("I refactored everything, looks great, bye!");
  assert.equal(result.contract, undefined);
  assert.equal(result.raw, undefined);
  assert.ok(
    result.errors.some((e) => e.includes("no JSON block found")),
    `expected a "no JSON block found" error, got: ${JSON.stringify(result.errors)}`,
  );
});

test("valid JSON that is not the contract: 'no JSON block matched'", () => {
  const text = fenced(JSON.stringify({ status: "done", files: ["a.ts"] }, null, 2));

  const result = parseCompletionFromText(text);
  assert.equal(result.contract, undefined);
  assert.ok(
    result.errors.some((e) => e.includes("no JSON block matched")),
    `expected a "no JSON block matched" error, got: ${JSON.stringify(result.errors)}`,
  );
  assert.ok(
    !result.errors.some((e) => e.includes("failed schema validation")),
    "non-contract JSON must not record a schema-validation error",
  );
});

test("near-miss (success true with empty outputs) records schema-validation error", () => {
  const nearMiss = { success: true, outputs: [] };
  const text = fenced(JSON.stringify(nearMiss, null, 2));

  const result = parseCompletionFromText(text);
  assert.equal(result.contract, undefined);
  assert.ok(
    result.errors.some((e) => e.includes("completion JSON failed schema validation")),
    `expected a schema-validation error, got: ${JSON.stringify(result.errors)}`,
  );
  assert.ok(
    result.errors.some((e) => e.includes("no JSON block matched")),
    "the terminal 'no JSON block matched' error must still be present",
  );
});

test("failure contract without error records schema-validation error", () => {
  const nearMiss = { success: false, outputs: [] };
  const result = parseCompletionFromText(fenced(JSON.stringify(nearMiss, null, 2)));

  assert.equal(result.contract, undefined);
  assert.ok(result.errors.some((e) => e.includes("completion JSON failed schema validation")));
});

test("empty string input errors without throwing", () => {
  const result = parseCompletionFromText("");
  assert.equal(result.contract, undefined);
  assert.equal(result.raw, undefined);
  assert.ok(
    result.errors.some((e) => e.includes("agent produced no final message text")),
    `expected the no-message error, got: ${JSON.stringify(result.errors)}`,
  );
});

test("completionPromptSection forbids runCommand and embeds the contract", () => {
  const section = completionPromptSection(CONTRACT);
  const renderedExample = JSON.stringify(CONTRACT, null, 2);

  assert.ok(section.includes("```json\n" + renderedExample + "\n```"));
  assert.ok(section.includes("## Completion contract (required)"));
  assert.ok(section.includes("Do not include `runCommand`"));
  // The respond stage is gone; the prompt must not point agents at it.
  assert.ok(!section.includes("respond"));

  const roundTrip = parseCompletionFromText(section);
  assert.deepEqual(roundTrip.contract, CONTRACT, "the embedded example must parse back");
});

test("completionContractExample never includes runCommand", () => {
  const example = completionContractExample(["hello.txt"]);
  const section = completionPromptSection(example);

  assert.ok(section.includes("Do not include `runCommand`"));
  assert.ok(!section.includes('"runCommand"'));
  assert.deepEqual(parseCompletionFromText(section).contract, example);
});

test("composeHarnessPrompt appends the completion contract outside the authored prompt", () => {
  const authoredPrompt = "# Demo task\n\nWrite `hello.txt`.";
  const example = completionContractExample(["hello.txt"]);
  const composed = composeHarnessPrompt(authoredPrompt, example);

  assert.ok(composed.startsWith(authoredPrompt + "\n\n"));
  assert.ok(composed.includes("## Completion contract (required)"));
  assert.ok(composed.includes('"success": true'));
  assert.ok(!composed.includes('"runCommand"'));
  assert.ok(composed.endsWith("\n"));

  const roundTrip = parseCompletionFromText(composed);
  assert.deepEqual(roundTrip.contract, example);
});

test("composeHarnessPrompt preserves authored prompt trailing whitespace", () => {
  const authoredPrompt = "# Demo task\n\nKeep these bytes.  \n";
  const composed = composeHarnessPrompt(authoredPrompt, completionContractExample(["hello.txt"]));

  assert.ok(composed.startsWith(authoredPrompt + "\n"));
});
