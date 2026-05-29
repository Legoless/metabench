#!/usr/bin/env bash
# Reference perf for mining/randomx.
#
# The reference baseline differs by environment:
#  - In a metabench Docker container, MiningKit (Apple-only) cannot build, so we
#    use the canonical tevador/RandomX C++ driver baked into the image
#    (/opt/rxref/rxperf, light mode, single-thread). This is the Linux baseline.
#  - On the host (--no-docker), we fall back to the MiningKit Swift reference via
#    run-perf.sh (the fair, like-for-like Swift baseline).
#
# Because the baseline differs between modes, perf ratios are only comparable
# within a single run (the README documents this).
#
# Args:  $1  reference workspace path (used by the host fallback)
# Env:   METABENCH_OUT, METABENCH_PERF_DURATION (default 10), METABENCH_PERF_WARMUP (default 2)

set -euo pipefail

WORKSPACE="${1:?reference workspace path required}"
OUT="${METABENCH_OUT:?METABENCH_OUT env var required}"
DURATION="${METABENCH_PERF_DURATION:-10}"
WARMUP="${METABENCH_PERF_WARMUP:-2}"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if [[ -x /opt/rxref/rxperf ]]; then
  echo "[reference] tevador RandomX C++ (light mode, single-thread) in container" >&2
  /opt/rxref/rxperf "${OUT}" --duration "${DURATION}" --warmup "${WARMUP}"
else
  echo "[reference] MiningKit Swift reference on host" >&2
  exec "${SCRIPT_DIR}/run-perf.sh" "${WORKSPACE}"
fi
