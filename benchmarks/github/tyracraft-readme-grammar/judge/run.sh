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
  if ! grep -Fq -- "It's a Minecraft for Play Station 2 built with Tyra Engine!" "$readme"; then
    add_failure '{"name":"readme-grammar","expected":"It'\''s a Minecraft for Play Station 2 built with Tyra Engine!","message":"README does not contain the corrected grammar"}'
  fi
  if grep -Fq -- "It's an Minecraft for Play Station 2 built with Tyra Engine!" "$readme"; then
    add_failure '{"name":"readme-grammar","actual":"It'\''s an Minecraft for Play Station 2 built with Tyra Engine!","message":"README still contains the incorrect article"}'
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
  "score_label": "readme_grammar"
}
JSON
