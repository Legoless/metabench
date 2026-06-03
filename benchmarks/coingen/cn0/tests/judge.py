#!/usr/bin/env python3
# Judge driver for coingen (runs in the TRUSTED step — has the truth, NOT the
# agent's code).
#
#   judge.py        (no arguments)
#
# Reads the agent's raw outputs from $METABENCH_RESPONSES ({results:[{algorithm,
# name, output_hex}]}) and the TRUSTED truth from $METABENCH_TRUTH (same shape).
# The truth is produced by the canonical Monero CryptoNight reference
# (tests/oracle.sh -> /opt/cnref/cnperf) over the SAME seeded, per-run-random
# inputs the agent's respond step consumed — so correctness is graded against the
# reference's own output, NOT a committed expectedHash. Matches each output to its
# truth by (algorithm, name) and compares byte-for-byte. Writes the standard
# metabench test-result JSON to $METABENCH_OUT. The agent's Solution never runs
# here, so it can never read the truth it is graded against.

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

    expected = {
        (r["algorithm"], r["name"]): (r.get("output_hex") or "").strip().lower()
        for r in truth.get("results", [])
    }

    results = []  # (name, expected, actual, passed)
    start = time.monotonic()
    for r in responses.get("results", []):
        key = (r.get("algorithm"), r.get("name"))
        exp = expected.get(key, "<no-truth>")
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
