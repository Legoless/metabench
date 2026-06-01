#!/usr/bin/env bash
# Reference solution for examples/sha256-python — a correct, idiomatic Python
# implementation of the iterated-SHA-256 responder (see ../../../prompt.md). Used
# both as the perf baseline and as the `echo` adapter's known-good copy. It is
# self-contained: it emits the whole `solve`, so it still works after `echo` copies
# ONLY this build.sh into a fresh workspace.
set -euo pipefail

cat > solve <<'EOF'
#!/usr/bin/env python3
import sys, hashlib

K = 4096  # total SHA-256 rounds per input


def main() -> int:
    if len(sys.argv) < 3 or sys.argv[1] != "hash":
        sys.stderr.write("usage: solve hash <key_hex>\n")
        return 2
    key = bytes.fromhex(sys.argv[2])
    for line in sys.stdin:
        h = line.strip()
        msg = key + (bytes.fromhex(h) if h else b"")
        d = hashlib.sha256(msg).digest()
        for _ in range(K - 1):
            d = hashlib.sha256(d).digest()
        sys.stdout.write(d.hex() + "\n")
        sys.stdout.flush()
    return 0


sys.exit(main())
EOF
chmod +x solve
