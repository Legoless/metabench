#!/usr/bin/env bash
# Reference perf for mining/randomx-open.
#
# This track is docker-only (it relies on the pinned multi-toolchain image), so
# the reference baseline is always the canonical tevador/RandomX C++ driver
# baked into the image (/opt/rxref/rxperf, light mode, single-thread).
#
# Args:  $1  reference workspace path (unused; the C++ baseline is in the image)
# Env:   METABENCH_OUT, METABENCH_PERF_DURATION (default 10), METABENCH_PERF_WARMUP (default 2)

set -euo pipefail

OUT="${METABENCH_OUT:?METABENCH_OUT env var required}"
DURATION="${METABENCH_PERF_DURATION:-10}"
WARMUP="${METABENCH_PERF_WARMUP:-2}"

if [[ -x /opt/rxref/rxperf ]]; then
  echo "[reference] tevador RandomX C++ (light mode, single-thread) in container" >&2
  /opt/rxref/rxperf "${OUT}" --duration "${DURATION}" --warmup "${WARMUP}"
else
  echo "[reference] /opt/rxref/rxperf missing — this track requires the docker image (do not use --no-docker)" >&2
  exit 2
fi
