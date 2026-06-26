#!/bin/sh
set -eu

responses="${METABENCH_RESPONSES:?METABENCH_RESPONSES env var required}"

python3 - "$responses" <<'PY'
import json
import os
from pathlib import Path
import sys
import time

start = time.time()
responses = json.load(open(sys.argv[1], encoding="utf-8"))
files = responses.get("files", {})
missing = set(responses.get("missing", []))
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

text = files.get("astropy/modeling/separable.py", "")

require("workspace-history-stripped", responses.get("workspace_history_stripped") is True, "workspace still contains .git history")
require("separable-file", "astropy/modeling/separable.py" not in missing and bool(text), "astropy/modeling/separable.py is missing")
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
