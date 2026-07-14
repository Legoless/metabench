#!/usr/bin/env bash
set -euo pipefail
cat > solve <<'EOF'
#!/usr/bin/env node
const U = ["B", "kB", "MB", "GB", "TB", "PB"];
function fmt(s) {
  let n = BigInt(s);
  let i = 0, pow = 1n; // pow = 1000^i
  while (i < 5 && n >= pow * 1000n) { pow *= 1000n; i++; }
  if (i === 0) return `${n.toString()} B`;
  let tenths = (n * 10n + pow / 2n) / pow; // round half up to 1 decimal (n >= 0)
  while (tenths >= 10000n && i < 5) { pow *= 1000n; i++; tenths = (n * 10n + pow / 2n) / pow; }
  return `${(tenths / 10n).toString()}.${(tenths % 10n).toString()} ${U[i]}`;
}
const rl = require("node:readline").createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const s = line.trim();
  if (s === "") return;
  process.stdout.write(fmt(s) + "\n");
});
EOF
chmod +x solve
