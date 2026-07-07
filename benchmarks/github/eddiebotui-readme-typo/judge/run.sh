#!/bin/sh
set -eu

workspace="${METABENCH_WORKSPACE:?METABENCH_WORKSPACE env var required}"
out="${METABENCH_OUT:?METABENCH_OUT env var required}"
readme="${workspace}/README.md"
failures=""
failed=0

add_failure() {
  if [ "$failed" -gt 0 ]; then
    failures="${failures},"
  fi
  failures="${failures}$1"
  failed=$((failed + 1))
}

if [ ! -f "$readme" ]; then
  add_failure '{"name":"README.md","message":"README.md is missing"}'
else
  if ! grep -Fq -- '- [Running the tests](#running-the-tests)' "$readme"; then
    add_failure '{"name":"readme-summary","expected":"- [Running the tests](#running-the-tests)","message":"README summary does not contain the corrected link text"}'
  fi
  if grep -Fq -- '- [Runing the tests](#running-the-tests)' "$readme"; then
    add_failure '{"name":"readme-summary","actual":"- [Runing the tests](#running-the-tests)","message":"README summary still contains the misspelled link text"}'
  fi
fi

if [ "$failed" -eq 0 ]; then
  passed=1
  completion=100
else
  passed=0
  completion=0
fi

cat >"$out" <<JSON
{
  "passed": $passed,
  "failed": $failed,
  "total": 1,
  "failures": [$failures],
  "duration_seconds": 0,
  "completion": $completion,
  "score": $completion,
  "score_label": "readme_typo"
}
JSON
