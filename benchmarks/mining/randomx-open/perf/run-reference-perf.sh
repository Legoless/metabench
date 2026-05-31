#!/usr/bin/env bash
# Reference perf for mining/randomx-open.
#
# Docker-only track. The reference baseline is the canonical tevador/RandomX C++
# RESPONDER (/opt/rxref/rx_ref_solve), timed by the SAME frozen driver
# (/opt/rxref/perf.py) used for the agent — so agent and reference are measured
# with byte-identical code.
#
# Args:  $1  reference workspace path (unused; the responder + driver are in the image)
# Env:   METABENCH_OUT, METABENCH_PERF_DURATION (default 10), METABENCH_PERF_WARMUP (default 2)

set -euo pipefail

: "${METABENCH_OUT:?METABENCH_OUT env var required}"

if [[ -x /opt/rxref/rx_ref_solve && -f /opt/rxref/perf.py ]]; then
  echo "[reference] tevador RandomX C++ responder, timed by frozen perf.py" >&2
  python3 /opt/rxref/perf.py /opt/rxref/rx_ref_solve
else
  echo "[reference] /opt/rxref/rx_ref_solve or perf.py missing — this track requires the docker image (do not use --no-docker)" >&2
  exit 2
fi
