#!/usr/bin/env bash
set -euo pipefail
cat > solve <<'EOF'
#!/usr/bin/env node
const rl = require("node:readline").createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const s = line.trim();
  if (s === "") return;
  let n = BigInt(s), c = 0n;
  for (let p = 5n; p <= n; p *= 5n) c += n / p;
  process.stdout.write(c.toString() + "\n");
});
EOF
chmod +x solve
