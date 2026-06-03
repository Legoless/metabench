#!/usr/bin/env python3
# Judge driver for mining/randomx-open (runs in the TRUSTED step).
#
#   judge.py        (no arguments)
#
# Reads the agent's raw outputs from $METABENCH_RESPONSES and the TRUSTED truth
# from $METABENCH_TRUTH. The truth is produced by the canonical tevador/RandomX
# C++ responder (tests/oracle.sh, via the same respond.py driver) over the SAME
# seeded, per-run-random inputs the agent's respond step consumed — so correctness
# is graded against the reference's own output, NOT a committed expected_hex. Both
# files come from the same driver over the same inputs.json, so group/vector order
# matches and we compare output_hex by position. Writes the standard metabench
# test-result JSON to $METABENCH_OUT. The agent's code never runs here, so it can
# never see the truth it is graded against.

import json
import os
import sys
import time


def main() -> int:
    truth_path = os.environ["METABENCH_TRUTH"]
    responses_path = os.environ["METABENCH_RESPONSES"]
    out_path = os.environ["METABENCH_OUT"]
    truth = json.load(open(truth_path))
    responses = json.load(open(responses_path))

    tgroups = truth.get("groups", [])
    rgroups = responses.get("groups", [])
    results = []  # (name, expected, actual, passed)
    start = time.monotonic()
    for gi, tg in enumerate(tgroups):
        rv = rgroups[gi].get("vectors", []) if gi < len(rgroups) else []
        for vi, v in enumerate(tg["vectors"]):
            expected = v["output_hex"].strip().lower()
            actual = (
                rv[vi]["output_hex"].strip().lower()
                if vi < len(rv) and rv[vi].get("output_hex")
                else "<missing>"
            )
            results.append((f"{tg['name']} / {v['name']}", expected, actual, actual == expected))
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
