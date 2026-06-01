#!/usr/bin/env bash
# Reference solution for examples/sha256-node — a correct, idiomatic Node.js
# implementation of the iterated-SHA-256 responder (see ../../../prompt.md). Used
# both as the perf baseline and as the `echo` adapter's known-good copy. Self-
# contained: emits the whole `solve`, so it still works after `echo` copies ONLY
# this build.sh into a fresh workspace.
set -euo pipefail

cat > solve <<'EOF'
#!/usr/bin/env node
"use strict";
const crypto = require("crypto");
const readline = require("readline");

const K = 4096; // total SHA-256 rounds per input

const args = process.argv.slice(2);
if (args[0] !== "hash" || args.length < 2) {
  process.stderr.write("usage: solve hash <key_hex>\n");
  process.exit(2);
}
const key = Buffer.from(args[1], "hex");

const rl = readline.createInterface({ input: process.stdin, terminal: false });
rl.on("line", (line) => {
  const h = line.trim();
  const inp = h ? Buffer.from(h, "hex") : Buffer.alloc(0);
  let d = crypto.createHash("sha256").update(Buffer.concat([key, inp])).digest();
  for (let i = 0; i < K - 1; i++) d = crypto.createHash("sha256").update(d).digest();
  process.stdout.write(d.toString("hex") + "\n");
});
EOF
chmod +x solve
