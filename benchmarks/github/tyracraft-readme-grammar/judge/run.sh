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
    if "It's a Minecraft for Play Station 2 built with Tyra Engine!" not in text:
        failures.append({
            "name": "readme-grammar",
            "expected": "It's a Minecraft for Play Station 2 built with Tyra Engine!",
            "message": "README does not contain the corrected grammar",
        })
    if "It's an Minecraft for Play Station 2 built with Tyra Engine!" in text:
        failures.append({
            "name": "readme-grammar",
            "actual": "It's an Minecraft for Play Station 2 built with Tyra Engine!",
            "message": "README still contains the incorrect article",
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
    "score_label": "readme_grammar",
}
Path(os.environ["METABENCH_OUT"]).write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
PY
