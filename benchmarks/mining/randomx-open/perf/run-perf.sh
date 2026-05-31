#!/usr/bin/env bash
# Performance runner for mining/randomx-open (agent solution).
#
# Builds the agent's solution then runs its `bench` mode against the canonical
# key/input, capturing the perf JSON it writes to stdout.
#
# Args:  $1  workspace path
# Env:   METABENCH_OUT, METABENCH_PERF_DURATION (default 10), METABENCH_PERF_WARMUP (default 2)

set -euo pipefail

WORKSPACE="${1:?workspace path required}"
OUT="${METABENCH_OUT:?METABENCH_OUT env var required}"
DURATION="${METABENCH_PERF_DURATION:-10}"
WARMUP="${METABENCH_PERF_WARMUP:-2}"

cd "${WORKSPACE}"

bash build.sh >&2
if [[ ! -x ./solve ]]; then
  echo "build.sh did not produce an executable ./solve" >&2
  exit 2
fi

# Canonical RandomX key + input, hex-encoded.
KEY_HEX="$(python3 -c 'print("test key 000".encode().hex())')"
INPUT_HEX="$(python3 -c 'print("This is a test".encode().hex())')"

./solve bench "${KEY_HEX}" "${INPUT_HEX}" "${WARMUP}" "${DURATION}" > "${OUT}"
