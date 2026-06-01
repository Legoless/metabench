#!/usr/bin/env bash
# Parity test runner for the examples/ suite (language-agnostic).
#
# Builds the agent's solution (build.sh -> ./solve), then runs the shared parity
# driver against the shared fixtures. Language-agnostic: only the `solve` contract
# and the shared driver matter.
#
# Args:  $1  workspace path (must contain the agent's build.sh)
# Env:   METABENCH_OUT  path to write test-result JSON

set -euo pipefail

WORKSPACE="${1:?workspace path required}"
OUT="${METABENCH_OUT:?METABENCH_OUT env var required}"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BENCHMARK_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
SHARED="$(cd "${BENCHMARK_DIR}/../_shared" && pwd)"
FIXTURES="${SHARED}/parity-fixtures.json"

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

python3 "${SHARED}/run.py" "${FIXTURES}" "${OUT}" "$(pwd)/solve"
