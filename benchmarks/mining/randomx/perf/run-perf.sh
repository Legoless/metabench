#!/usr/bin/env bash
# Performance runner for mining/randomx.
#
# Builds and runs MetabenchPerf inside the given Swift package and captures
# H/s + per-second samples. Works identically for the agent's workspace and the
# reference workspace (both expose a MetabenchPerf executable over the same
# Solution.RandomX API).
#
# Args:
#   $1  workspace path
# Env:
#   METABENCH_OUT             path to write perf-result JSON
#   METABENCH_PERF_DURATION   measurement seconds (default 10)
#   METABENCH_PERF_WARMUP     warmup seconds (default 2)
#   METABENCH_MININGKIT_PATH  (reference only) path to the MiningKit checkout

set -euo pipefail

WORKSPACE="${1:?workspace path required}"
OUT="${METABENCH_OUT:?METABENCH_OUT env var required}"
DURATION="${METABENCH_PERF_DURATION:-10}"
WARMUP="${METABENCH_PERF_WARMUP:-2}"

cd "${WORKSPACE}"

# Build release; suppress most output but surface errors via stderr.
swift build -c release --product MetabenchPerf >&2

# Run; the binary writes JSON directly to $OUT.
.build/release/MetabenchPerf "${OUT}" --duration "${DURATION}" --warmup "${WARMUP}"
