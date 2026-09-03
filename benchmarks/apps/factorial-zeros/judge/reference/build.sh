#!/usr/bin/env bash
# Reference solution (trusted, judge/ only — never visible to the agent).
set -euo pipefail

cat > solve <<'EOF'
#!/usr/bin/env node
// Trailing zeros of N! = sum_{k>=1} floor(N / 5^k) (Legendre's formula: the
// base-5 valuation, since factors of 2 are never the scarce side).
const fs = require("node:fs");
const lines = fs.readFileSync(0, "utf8").split("\n");
if (lines.length && lines[lines.length - 1] === "") lines.pop();
const out = [];
for (const line of lines) {
  let n = BigInt(line.trim());
  let zeros = 0n;
  for (let pow = 5n; pow <= n; pow *= 5n) zeros += n / pow;
  out.push(zeros.toString());
}
process.stdout.write(out.join("\n") + (out.length ? "\n" : ""));
EOF
chmod +x solve
