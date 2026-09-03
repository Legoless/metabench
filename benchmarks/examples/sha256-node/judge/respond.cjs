#!/usr/bin/env node
const { readFileSync, writeFileSync } = require("node:fs");
const { spawnSync } = require("node:child_process");

// The child is agent-authored code. Strip metabench's own variables from its
// environment so it cannot read the answer key ($METABENCH_INPUTS) or the
// grader's output path ($METABENCH_OUT) instead of computing the answer.
function agentEnv() {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith("METABENCH_")) env[key] = value;
  }
  return env;
}

const GROUP_TIMEOUT_MS = 300_000;

function main() {
  const inputsPath = process.env.METABENCH_INPUTS;
  const outPath = process.env.METABENCH_OUT;
  const solve = process.argv[2];
  if (!inputsPath || !outPath || !solve) {
    console.error("usage: respond.js <solve_executable>");
    process.exit(2);
  }

  const data = JSON.parse(readFileSync(inputsPath, "utf8"));
  const outGroups = [];
  for (const group of data.groups ?? []) {
    const vectors = group.vectors ?? [];
    const stdin = vectors.map((v) => `${String(v.input_hex ?? "").trim()}\n`).join("");
    const child = spawnSync(solve, ["hash", group.key_hex], {
      env: agentEnv(),
      input: stdin,
      encoding: "utf8",
      timeout: GROUP_TIMEOUT_MS,
      maxBuffer: 16 * 1024 * 1024,
    });

    let err = null;
    if (child.error) {
      err = child.error.code === "ETIMEDOUT" ? "solve timed out" : `solve failed: ${child.error.message}`;
    } else if (child.status !== 0) {
      err = `solve exited ${child.status}`;
    }
    if (err) {
      console.error(`[respond] group '${group.name}': ${err}`);
    }

    const outlines = String(child.stdout ?? "")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    outGroups.push({
      name: group.name,
      vectors: vectors.map((vector, index) => ({
        name: vector.name,
        output_hex: index < outlines.length ? outlines[index].toLowerCase() : "",
      })),
    });
  }

  writeFileSync(outPath, `${JSON.stringify({ groups: outGroups }, null, 2)}\n`, "utf8");
  const count = outGroups.reduce((sum, group) => sum + group.vectors.length, 0);
  console.error(`[respond] wrote ${count} outputs`);
}

main();
