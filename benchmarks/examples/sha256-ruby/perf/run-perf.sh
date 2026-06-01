#!/usr/bin/env bash
# Performance runner for the examples/ suite (agent solution).
#
# Builds the agent's solution, then hands its `./solve hash` responder to the
# shared frozen perf driver, which owns all timing and writes the perf JSON.
#
# Args:  $1  workspace path
# Env:   METABENCH_OUT, METABENCH_PERF_DURATION (default 10), METABENCH_PERF_WARMUP (default 2)

set -euo pipefail

WORKSPACE="${1:?workspace path required}"
: "${METABENCH_OUT:?METABENCH_OUT env var required}"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BENCHMARK_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
SHARED="$(cd "${BENCHMARK_DIR}/../_shared" && pwd)"

cd "${WORKSPACE}"

bash build.sh >&2
if [[ ! -x ./solve ]]; then
  echo "build.sh did not produce an executable ./solve" >&2
  exit 2
fi

python3 "${SHARED}/perf.py" "$(pwd)/solve"
