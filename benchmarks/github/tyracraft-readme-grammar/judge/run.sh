#!/bin/sh
set -eu

workspace="${METABENCH_WORKSPACE:?METABENCH_WORKSPACE env var required}"
out="${METABENCH_OUT:?METABENCH_OUT env var required}"
readme="${workspace}/README.md"
expected="$(CDPATH= cd -- "$(dirname -- "$0")/expected" && pwd)/README.md"
completion=0
pattern="^It's (a )?Minecraft for ((the|Sony) )?Play ?Station 2 built with Tyra Engine!$"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

if [ "$(grep -Ec "$pattern" "$readme" || true)" -eq 1 ]; then
  sed -E "/^<!-- METABENCH MODIFICATION NOTICE START -->$/,/^<!-- METABENCH MODIFICATION NOTICE END -->$/d; s#$pattern#<corrected sentence>#" "$readme" >"$tmp/readme"
  sed -E "/^<!-- METABENCH MODIFICATION NOTICE START -->$/,/^<!-- METABENCH MODIFICATION NOTICE END -->$/d; s#$pattern#<corrected sentence>#" "$expected" >"$tmp/expected"
fi

if cmp -s "$tmp/readme" "$tmp/expected"; then
  completion=1
fi

cat >"$out" <<JSON
{
  "duration": 0,
  "completion": $completion
}
JSON
