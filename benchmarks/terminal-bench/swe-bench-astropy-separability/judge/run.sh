#!/bin/sh
set -eu

workspace="${1:-${METABENCH_WORKSPACE:-/workspace}}"
target="$workspace/astropy/modeling/separable.py"

python3 - "$workspace" "$target" <<'PY'
import json
import os
import sys
import time
from pathlib import Path

start = time.time()
workspace = Path(sys.argv[1])
target = Path(sys.argv[2])
failures = []

def require(name, ok, message, expected=None, actual=None):
    if ok:
        return
    failure = {"name": name, "message": message}
    if expected is not None:
        failure["expected"] = expected
    if actual is not None:
        failure["actual"] = actual
    failures.append(failure)

text = target.read_text(encoding="utf-8") if target.is_file() else ""

require("workspace-history-stripped", not (workspace / ".git").exists(), "workspace still contains .git history")
require("separable-file", target.is_file(), "astropy/modeling/separable.py is missing")
require(
    "right-matrix-preserved",
    "cright[-right.shape[0]:, -right.shape[1]:] = right" in text,
    "nested compound separability should copy the right-hand separability matrix",
    expected="cright[-right.shape[0]:, -right.shape[1]:] = right",
)
require(
    "old-fill-removed",
    "cright[-right.shape[0]:, -right.shape[1]:] = 1" not in text,
    "old scalar fill still collapses nested right-hand separability",
    actual="cright[-right.shape[0]:, -right.shape[1]:] = 1",
)
require(
    "cstack-shape-intact",
    "cright = np.zeros((noutp, right.shape[1]))" in text and "return np.hstack([cleft, cright])" in text,
    "_cstack should retain its existing matrix allocation and hstack shape",
)

passed = 0 if failures else 1
result = {
    "passed": passed,
    "failed": len(failures),
    "total": 1,
    "failures": failures,
    "duration_seconds": round(time.time() - start, 6),
    "completion": 100 if passed else 0,
    "score": 100 if passed else 0,
    "score_label": "terminal_bench_static_contract",
}
Path(os.environ["METABENCH_OUT"]).write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
PY
