#!/usr/bin/env python3
# Judge driver for coingen (runs in the TRUSTED step — has the fixtures, NOT the
# agent's code).
#
#   judge.py <fixtures.json>
#
# Reads the agent's raw outputs from $METABENCH_RESPONSES ({results:[{algorithm,
# name, output_hex}]}) and the committed fixtures ({cases:[{algorithm, name,
# expectedHash, ...}]}), matches each output to its expected hash by
# (algorithm, name), and compares byte-for-byte. Writes the standard metabench
# test-result JSON to $METABENCH_OUT. The agent's Solution never runs here, so it
# can never read the expected hashes it is graded against.

import json
import os
import sys
import time


def main() -> int:
    responses_path = os.environ["METABENCH_RESPONSES"]
    out_path = os.environ["METABENCH_OUT"]
    fixtures = json.load(open(sys.argv[1]))
    responses = json.load(open(responses_path))

    expected = {}
    for c in fixtures.get("cases", []):
        label = c.get("name") or c.get("inputName") or "<unnamed>"
        if c.get("expectedHash") is not None:
            expected[(c["algorithm"], label)] = c["expectedHash"].strip().lower()

    results = []  # (name, expected, actual, passed)
    start = time.monotonic()
    for r in responses.get("results", []):
        key = (r.get("algorithm"), r.get("name"))
        exp = expected.get(key, "<no-fixture>")
        act = (r.get("output_hex") or "").strip().lower()
        name = f"{r.get('algorithm')} - {r.get('name')}"
        results.append((name, exp, act, exp == act))
    duration = time.monotonic() - start

    passed = sum(1 for x in results if x[3])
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
    sys.stderr.write(f"[judge] passed={passed}/{len(results)} ({failed} failed)\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
