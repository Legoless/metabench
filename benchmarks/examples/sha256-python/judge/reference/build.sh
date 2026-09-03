#!/usr/bin/env bash
# Reference solution (trusted, judge/ only — never visible to the agent). Proves
# the judge can award 1.0; a judge never scored against a known-good solution is
# a silent floor on every harness's score.
set -euo pipefail

cat > solve <<'EOF'
#!/usr/bin/env python3
# K = 4096 total rounds: d = SHA256(key || input), then SHA256(d) K-1 times.
import hashlib
import sys

ROUNDS = 4096
key = bytes.fromhex(sys.argv[2] if len(sys.argv) > 2 else "")

for line in sys.stdin:
    digest = hashlib.sha256(key + bytes.fromhex(line.strip())).digest()
    for _ in range(ROUNDS - 1):
        digest = hashlib.sha256(digest).digest()
    # Reply per line: the judge feeds one input at a time and waits for each answer.
    sys.stdout.write(digest.hex() + "\n")
    sys.stdout.flush()
EOF
chmod +x solve
