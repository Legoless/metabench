#!/bin/sh
set -eu

workspace="${1:-${METABENCH_WORKSPACE:-/workspace}}"
readme="$workspace/README.md"

python3 - "$readme" <<'PY'
import json
import os
import sys
import time
from pathlib import Path

start = time.time()
readme = Path(sys.argv[1])
failures = []

if not readme.is_file():
    failures.append({"name": "README.md", "message": "README.md is missing"})
    text = ""
else:
    text = readme.read_text(encoding="utf-8")
    if "- [Running the tests](#running-the-tests)" not in text:
        failures.append({
            "name": "readme-summary",
            "expected": "- [Running the tests](#running-the-tests)",
            "message": "README summary does not contain the corrected link text",
        })
    if "- [Runing the tests](#running-the-tests)" in text:
        failures.append({
            "name": "readme-summary",
            "actual": "- [Runing the tests](#running-the-tests)",
            "message": "README summary still contains the misspelled link text",
        })

passed = 0 if failures else 1
result = {
    "passed": passed,
    "failed": len(failures),
    "total": 1,
    "failures": failures,
    "duration_seconds": round(time.time() - start, 6),
    "completion": 100 if passed else 0,
    "score": 100 if passed else 0,
    "score_label": "readme_typo",
}
Path(os.environ["METABENCH_OUT"]).write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
PY
