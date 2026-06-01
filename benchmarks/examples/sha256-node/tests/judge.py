#!/usr/bin/env python3
# Judge driver for the examples/ suite (runs in the TRUSTED step).
#
#   judge.py <fixtures.json>
#
# Reads the agent's raw outputs from $METABENCH_RESPONSES and the committed
# fixtures (with expected_hex), compares byte-for-byte by position, and writes the
# standard metabench test-result JSON to $METABENCH_OUT. The agent's code never
# runs here, so it can never see the expected values it is graded against.

import json
import os
import sys
import time


def main() -> int:
    responses_path = os.environ["METABENCH_RESPONSES"]
    out_path = os.environ["METABENCH_OUT"]
    fixtures = json.load(open(sys.argv[1]))
    responses = json.load(open(responses_path))

    fgroups = fixtures.get("groups", [])
    rgroups = responses.get("groups", [])
    results = []  # (name, expected, actual, passed)
    start = time.monotonic()
    for gi, fg in enumerate(fgroups):
        rv = rgroups[gi].get("vectors", []) if gi < len(rgroups) else []
        for vi, v in enumerate(fg["vectors"]):
            expected = v["expected_hex"].strip().lower()
            actual = (
                rv[vi]["output_hex"].strip().lower()
                if vi < len(rv) and rv[vi].get("output_hex")
                else "<missing>"
            )
            results.append((f"{fg['name']} / {v['name']}", expected, actual, actual == expected))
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
    sys.stderr.write(f"[judge] passed={passed}/{len(results)} ({failed} failed)\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
