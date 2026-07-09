#!/bin/sh
set -eu

workspace="${METABENCH_WORKSPACE:?METABENCH_WORKSPACE env var required}"
out="${METABENCH_OUT:?METABENCH_OUT env var required}"
readme="${workspace}/README.md"
failed=0

if [ ! -f "$readme" ]; then
  failed=$((failed + 1))
else
  if ! grep -Fq -- "It's a Minecraft for Play Station 2 built with Tyra Engine!" "$readme"; then
    failed=$((failed + 1))
  fi
  if grep -Fq -- "It's an Minecraft for Play Station 2 built with Tyra Engine!" "$readme"; then
    failed=$((failed + 1))
  fi
fi

if [ "$failed" -eq 0 ]; then
  completion=1
  score=100
else
  completion=0
  score=0
fi

cat >"$out" <<JSON
{
  "duration": 0,
  "completion": $completion,
  "score": $score,
  "score_label": "readme_grammar"
}
JSON
