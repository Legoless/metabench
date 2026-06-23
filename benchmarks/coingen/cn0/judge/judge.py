#!/usr/bin/env python3
import json
import os
import sys
import time


def label(case):
    return case.get("name") or case.get("inputName") or "<unnamed>"


def main() -> int:
    if len(sys.argv) != 3:
        sys.stderr.write("usage: judge.py <fixtures.json> <responses.json>\n")
        return 2
    with open(sys.argv[1], "r", encoding="utf-8") as f:
        fixtures = json.load(f)
    with open(sys.argv[2], "r", encoding="utf-8") as f:
        responses = json.load(f)
    out_path = os.environ["METABENCH_OUT"]

    response_by_key = {
        (r.get("algorithm"), r.get("name")): (r.get("output_hex") or "").strip().lower()
        for r in responses.get("results", [])
    }
    results = []
    start = time.monotonic()
    for case in fixtures.get("cases", []):
        algorithm = case.get("algorithm")
        name = label(case)
        expected = (case.get("expectedHash") or "<missing expected>").strip().lower()
        actual = response_by_key.get((algorithm, name), "<missing>")
        results.append((f"{algorithm} - {name}", expected, actual, actual == expected))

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
