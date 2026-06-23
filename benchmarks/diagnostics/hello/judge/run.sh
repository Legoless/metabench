#!/usr/bin/env bash
set -euo pipefail

WORKSPACE="${1:?workspace path required}"
OUT="${METABENCH_OUT:?METABENCH_OUT env var required}"
TARGET="${WORKSPACE}/hello.txt"
EXPECTED="hello"

if [[ -f "${TARGET}" ]]; then
  ACTUAL="$(cat "${TARGET}")"
else
  ACTUAL="<missing>"
fi

python3 - "${OUT}" "${EXPECTED}" "${ACTUAL}" <<'PYJSON'
import json
import sys
out, expected, actual = sys.argv[1:4]
passed = int(actual == expected)
failed = 1 - passed
payload = {
    "passed": passed,
    "failed": failed,
    "total": 1,
    "completion": float(passed * 100),
    "score": int(passed * 100),
    "score_label": "correctness",
    "failures": [] if passed else [{"name": "hello.txt content", "expected": expected, "actual": actual}],
    "duration_seconds": 0.0,
}
with open(out, "w", encoding="utf-8") as f:
    json.dump(payload, f, indent=2)
    f.write("\n")
PYJSON
