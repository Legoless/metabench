#!/usr/bin/env python3
# Language-agnostic parity harness for mining/randomx-open.
#
#   run.py <fixtures.json> <out.json> <solve_executable>
#
# Groups fixtures by key (cache derivation is expensive). For each group, runs
#   solve hash <key_hex>
# feeding the group's input_hex lines on stdin, reads one hash_hex per line from
# stdout, and compares byte-for-byte against expected_hex. Writes the standard
# metabench test-result JSON to <out.json>. Always exits 0 once it has run (a
# build/exec failure surfaces as failed vectors, not an infra error).

import json
import subprocess
import sys
import time

PER_GROUP_TIMEOUT = 1800  # seconds; a whole key group (cache build + its inputs)


def main() -> int:
    fixtures_path, out_path, solve = sys.argv[1], sys.argv[2], sys.argv[3]
    data = json.load(open(fixtures_path))
    groups = data.get("groups", [])

    results = []  # (name, expected, actual, passed)
    start = time.monotonic()
    for g in groups:
        key_hex = g["key_hex"]
        vectors = g["vectors"]
        stdin = "".join(v["input_hex"].strip() + "\n" for v in vectors)
        outlines = []
        err = None
        try:
            p = subprocess.run(
                [solve, "hash", key_hex],
                input=stdin, capture_output=True, text=True, timeout=PER_GROUP_TIMEOUT,
            )
            outlines = [ln.strip() for ln in p.stdout.splitlines() if ln.strip()]
            if p.returncode != 0:
                err = f"solve exited {p.returncode}"
        except subprocess.TimeoutExpired:
            err = "solve timed out"
        except Exception as e:  # missing executable, etc.
            err = f"solve failed: {e}"
        if err:
            sys.stderr.write(f"[harness] group '{g['name']}': {err}\n")
        for i, v in enumerate(vectors):
            expected = v["expected_hex"].strip().lower()
            actual = outlines[i].lower() if i < len(outlines) else "<missing>"
            results.append((f"{g['name']} / {v['name']}", expected, actual, actual == expected))
    duration = time.monotonic() - start

    passed = sum(1 for r in results if r[3])
    failed = len(results) - passed
    out = {
        "passed": passed,
        "failed": failed,
        "total": len(results),
        "failures": [
            {"name": n, "expected": e, "actual": a} for (n, e, a, ok) in results if not ok
        ],
        "duration_seconds": duration,
    }
    json.dump(out, open(out_path, "w"), indent=2)
    sys.stderr.write(f"[harness] passed={passed}/{len(results)} ({failed} failed)\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
