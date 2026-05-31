#!/usr/bin/env bash
# Performance runner for mining/randomx-open (agent solution).
#
# Builds the agent's solution, then hands its `./solve hash` responder to the
# FROZEN perf driver (/opt/rxref/perf.py), which owns all timing and writes the
# perf JSON to $METABENCH_OUT. The agent never times anything.
#
# Args:  $1  workspace path
# Env:   METABENCH_OUT, METABENCH_PERF_DURATION (default 10), METABENCH_PERF_WARMUP (default 2)

set -euo pipefail

WORKSPACE="${1:?workspace path required}"
: "${METABENCH_OUT:?METABENCH_OUT env var required}"

cd "${WORKSPACE}"

bash build.sh >&2
if [[ ! -x ./solve ]]; then
  echo "build.sh did not produce an executable ./solve" >&2
  exit 2
fi

python3 /opt/rxref/perf.py "$(pwd)/solve"
