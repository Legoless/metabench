#!/usr/bin/env node
function fail(message) {
  if (process.argv.includes("--json")) {
    console.log(JSON.stringify({ ok: false, error: message }, null, 2));
  } else {
    console.error(`[metabench] ${message}`);
  }
  process.exit(1);
}

function handleImportError(err) {
  if (err?.code === "ERR_MODULE_NOT_FOUND" && String(err.url).endsWith("/dist/cli.js")) {
    fail("dist/cli.js is missing; run `npm run build` first");
  }
  if (process.argv.includes("--json")) fail(err instanceof Error ? err.message : String(err));
  console.error(err);
  process.exit(1);
}

// Checked before importing dist/: an older Node fails there with a raw SyntaxError.
const nodeMajor = Number(process.versions.node.split(".")[0]);
if (nodeMajor < 24) fail(`metabench requires Node >= 24 (running ${process.versions.node})`);

import("../dist/cli.js").then((m) => m.main().catch((err) => m.handleFatalError(err))).catch(handleImportError);
