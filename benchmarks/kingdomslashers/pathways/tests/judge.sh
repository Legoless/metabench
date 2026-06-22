#!/usr/bin/env bash
set -euo pipefail

: "${METABENCH_OUT:?METABENCH_OUT env var required}"
: "${METABENCH_RESPONSES:?METABENCH_RESPONSES env var required}"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BENCHMARK_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
REFERENCE="${BENCHMARK_DIR}/reference/pathways/expected-paths.json"

if [[ ! -f "${REFERENCE}" ]]; then
  echo "reference fixture not found: ${REFERENCE}" >&2
  exit 2
fi

python3 "${SCRIPT_DIR}/judge.py" "${REFERENCE}" "${METABENCH_RESPONSES}"
