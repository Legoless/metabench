#!/usr/bin/env bash
# Reference solution. Lives under judge/ so it is trusted and Room B only — the
# agent never sees it. Its job is to prove the judge can actually award 1.0; a
# judge that has never scored a known-good solution is a silent floor on every
# harness's score.
set -euo pipefail

cat > solve <<'EOF'
#!/usr/bin/env node
// K = 4096 total rounds: d = SHA256(key || input), then SHA256(d) K-1 times.
const crypto = require("node:crypto");
const readline = require("node:readline");

const ROUNDS = 4096;
const key = Buffer.from(process.argv[3] ?? "", "hex");

const rl = readline.createInterface({ input: process.stdin, terminal: false });
rl.on("line", (line) => {
  let digest = crypto.createHash("sha256").update(Buffer.concat([key, Buffer.from(line.trim(), "hex")])).digest();
  for (let round = 1; round < ROUNDS; round++) {
    digest = crypto.createHash("sha256").update(digest).digest();
  }
  // Reply per line: the judge feeds one input at a time and waits for each answer.
  process.stdout.write(digest.toString("hex") + "\n");
});
EOF
chmod +x solve
