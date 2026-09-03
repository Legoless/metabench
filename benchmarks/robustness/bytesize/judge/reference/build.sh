#!/usr/bin/env bash
# Reference solution (trusted, judge/ only — never visible to the agent).
set -euo pipefail

cat > solve <<'EOF'
#!/usr/bin/env node
// Decimal byte sizes, exact per spec. All rounding is BigInt: n*10 and 1000^i
// exceed 53-bit floats at the top of the range.
const fs = require("node:fs");
const UNITS = ["B", "kB", "MB", "GB", "TB", "PB"];

function format(n) {
  // Largest i in 0..5 with n >= 1000^i.
  let i = 0;
  let scale = 1n;
  while (i < 5 && n / (scale * 1000n) >= 1n) { scale *= 1000n; i++; }
  if (i === 0) return `${n.toString()} B`;

  // value = n / scale, rounded half-up to one decimal: tenths = round(n*10/scale).
  let tenths = (n * 10n + scale / 2n) / scale;
  // Carry: reaching 1000.0 moves up a unit, except at PB where values may exceed it.
  if (tenths >= 10000n && i < 5) {
    i++;
    scale *= 1000n;
    tenths = (n * 10n + scale / 2n) / scale;
  }
  return `${(tenths / 10n).toString()}.${(tenths % 10n).toString()} ${UNITS[i]}`;
}

const lines = fs.readFileSync(0, "utf8").split("\n");
if (lines.length && lines[lines.length - 1] === "") lines.pop();
const out = lines.map((line) => format(BigInt(line.trim())));
process.stdout.write(out.join("\n") + (out.length ? "\n" : ""));
EOF
chmod +x solve
