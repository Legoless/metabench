#!/usr/bin/env bash
# Judge runner for coingen/cn1 — runs in the TRUSTED container (fixtures present,
# agent workspace ABSENT). Compares the raw outputs from respond against the
# committed expected hashes.
#
# Env:  METABENCH_OUT (test-result.json), METABENCH_RESPONSES (outputs.json)
set -euo pipefail

: "${METABENCH_OUT:?METABENCH_OUT env var required}"
: "${METABENCH_RESPONSES:?METABENCH_RESPONSES env var required}"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BENCHMARK_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
FIXTURES="$(cd "${BENCHMARK_DIR}/../_shared" && pwd)/parity-fixtures.json"

if [[ ! -f "${FIXTURES}" ]]; then
  echo "fixtures not found: ${FIXTURES}" >&2
  exit 2
fi

python3 "${SCRIPT_DIR}/judge.py" "${FIXTURES}"
