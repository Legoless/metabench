#!/usr/bin/env python3
import json
import os
import sys
import time


def load(path):
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)


def main() -> int:
    if len(sys.argv) != 3:
        sys.stderr.write("usage: judge.py <fixtures.json> <responses.json>\n")
        return 2
    fixtures = load(sys.argv[1])
    responses = load(sys.argv[2])
    out_path = os.environ["METABENCH_OUT"]

    fgroups = fixtures.get("groups", [])
    rgroups = responses.get("groups", [])
    results = []
    start = time.monotonic()
    for gi, fg in enumerate(fgroups):
        rvectors = rgroups[gi].get("vectors", []) if gi < len(rgroups) else []
        for vi, vector in enumerate(fg.get("vectors", [])):
            expected = (vector.get("expected_hex") or "<missing expected>").strip().lower()
            raw = rvectors[vi].get("output_hex") if vi < len(rvectors) else None
            actual = raw.strip().lower() if isinstance(raw, str) else "<missing>"
            results.append((f"{fg.get('name', gi)} / {vector.get('name', vi)}", expected, actual, actual == expected))

    passed = sum(1 for r in results if r[3])
    total = len(results)
    failed = total - passed
    completion = (passed / total) * 100.0 if total else 0.0
    payload = {
        "passed": passed,
        "failed": failed,
        "total": total,
        "completion": completion,
        "score": int(round(completion)),
        "score_label": "correctness",
        "failures": [
            {"name": name, "expected": expected, "actual": actual}
            for (name, expected, actual, ok) in results if not ok
        ],
        "duration_seconds": time.monotonic() - start,
    }
    with open(out_path, "w", encoding="utf-8") as f:
        json.dump(payload, f, indent=2)
        f.write("\n")
    sys.stderr.write(f"[judge] passed={passed}/{total} ({failed} failed)\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
