#!/usr/bin/env bash
# Reference perf for coingen/cn1. Runs in the TRUSTED reference image (the agent's
# code is absent). Times the canonical Monero CryptoNight cn/0 (/opt/cnref/cnperf,
# built portable in the reference image stage) over the canonical input.
#
# Args:  $1  reference workspace path (unused; the driver is baked in the image)
# Env:   METABENCH_OUT, METABENCH_PERF_DURATION (default 10), METABENCH_PERF_WARMUP (default 2)
set -euo pipefail

: "${METABENCH_OUT:?METABENCH_OUT env var required}"
DURATION="${METABENCH_PERF_DURATION:-10}"
WARMUP="${METABENCH_PERF_WARMUP:-2}"

if [[ ! -x /opt/cnref/cnperf ]]; then
  echo "[reference] /opt/cnref/cnperf missing — this track requires the docker reference image" >&2
  exit 2
fi

echo "[reference] Monero CryptoNight cn/0 (portable soft-AES) in container" >&2
/opt/cnref/cnperf "${METABENCH_OUT}" --variant 0 --duration "${DURATION}" --warmup "${WARMUP}"
