#!/usr/bin/env bash
# Parity test runner for mining/randomx-open (language-agnostic).
#
# Builds the agent's solution (build.sh -> ./solve) then runs the Python parity
# driver against the shared RandomX fixtures.
#
# Args:  $1  workspace path (must contain the agent's build.sh)
# Env:   METABENCH_OUT  path to write test-result JSON

set -euo pipefail

WORKSPACE="${1:?workspace path required}"
OUT="${METABENCH_OUT:?METABENCH_OUT env var required}"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BENCHMARK_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
FIXTURES="${BENCHMARK_DIR}/../_shared/parity-fixtures.json"

if [[ ! -f "${FIXTURES}" ]]; then
  echo "fixtures not found: ${FIXTURES}" >&2
  exit 2
fi

cd "${WORKSPACE}"

echo "[build] bash build.sh" >&2
bash build.sh >&2

if [[ ! -x ./solve ]]; then
  echo "build.sh did not produce an executable ./solve" >&2
  exit 2
fi

python3 "${SCRIPT_DIR}/run.py" "${FIXTURES}" "${OUT}" "$(pwd)/solve"
