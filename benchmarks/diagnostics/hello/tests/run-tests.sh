#!/usr/bin/env bash
# Diagnostic test: checks that workspace/hello.txt contains exactly "hello" (5 bytes).
#
# Args:
#   $1  workspace path
# Env:
#   METABENCH_OUT  path to write test-result JSON

set -euo pipefail

WORKSPACE="${1:?workspace path required}"
OUT="${METABENCH_OUT:?METABENCH_OUT env var required}"

target="${WORKSPACE}/hello.txt"
expected_hex="68656c6c6f"

if [[ ! -f "${target}" ]]; then
  cat > "${OUT}" <<JSON
{
  "passed": 0,
  "failed": 1,
  "total": 1,
  "failures": [{"name": "hello.txt exists", "expected": "${expected_hex}", "actual": "<missing>"}],
  "duration_seconds": 0.0
}
JSON
  exit 0
fi

actual_hex="$(xxd -p < "${target}" | tr -d '\n')"

if [[ "${actual_hex}" == "${expected_hex}" ]]; then
  cat > "${OUT}" <<JSON
{
  "passed": 1,
  "failed": 0,
  "total": 1,
  "failures": [],
  "duration_seconds": 0.0
}
JSON
else
  cat > "${OUT}" <<JSON
{
  "passed": 0,
  "failed": 1,
  "total": 1,
  "failures": [{"name": "hello.txt content", "expected": "${expected_hex}", "actual": "${actual_hex}"}],
  "duration_seconds": 0.0
}
JSON
fi
