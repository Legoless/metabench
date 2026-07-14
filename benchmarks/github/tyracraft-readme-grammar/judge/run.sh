#!/bin/sh
set -eu

workspace="${METABENCH_WORKSPACE:?METABENCH_WORKSPACE env var required}"
out="${METABENCH_OUT:?METABENCH_OUT env var required}"
readme="${workspace}/README.md"
reference="$(CDPATH= cd -- "$(dirname -- "$0")/../reference/text/solution" && pwd)/README.md"
completion=0

if cmp -s "$readme" "$reference"; then
  completion=1
fi

cat >"$out" <<JSON
{
  "duration": 0,
  "completion": $completion
}
JSON
