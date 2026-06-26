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

core = files.get("core/core.go", "")
lexer = files.get("parser/lexer.go", "")
default_args = files.get("parser/default_args.go", "")

require("workspace-history-stripped", responses.get("workspace_history_stripped") is True, "workspace still contains .git history")
require("default-args-file", "parser/default_args.go" not in missing and bool(default_args), "parser/default_args.go is missing")
require(
    "parse-src-hook",
    "parser.ParseSrc(string(body))" in core and "scanner.Init(string(body))" not in core,
    "core.Import should parse module source through parser.ParseSrc",
    expected="parser.ParseSrc(string(body))",
)
require(
    "lexer-rewrite-hook",
    "rewriteDefaultArgumentFunctions(string(s.src))" in lexer and "func ParseSrc(src string) (ast.Stmt, error)" in lexer,
    "parser/lexer.go should expose ParseSrc and run the default-argument rewrite",
)
for token in [
    "func rewriteDefaultArgumentFunctions",
    "func parseDefaultArgumentParams",
    "func buildDefaultArgumentPrologue",
    "__anko_default_args_",
    "invalid default argument declaration",
]:
    require(
        f"default-args-{token}",
        token in default_args,
        f"parser/default_args.go does not contain required token {token!r}",
        expected=token,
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
    "score_label": "deepswe_static_contract",
}
Path(os.environ["METABENCH_OUT"]).write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
PY
