#!/usr/bin/env node
function handleImportError(err) {
  if (process.argv.includes("--json")) {
    const message = err instanceof Error ? err.message : String(err);
    console.log(JSON.stringify({ ok: false, error: message }, null, 2));
  } else {
    console.error(err);
  }
  process.exit(1);
}

import("../dist/cli.js").then((m) => m.main().catch((err) => m.handleFatalError(err))).catch(handleImportError);
