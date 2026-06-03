#!/usr/bin/env bash
# Oracle driver for mining/randomx-open — computes the TRUSTED truth for the
# reference-as-oracle correctness path.
#
# Reuses the SAME frozen respond.py driver the agent's respond step uses, but runs
# it against the canonical tevador/RandomX C++ RESPONDER prebaked at
# /opt/rxref/rx_ref_solve (built in the reference image stage). The truth is thus
# the canonical RandomX output over the SEEDED, per-run-random inputs — NOT a
# committed expected_hex — and is produced by byte-identical code to respond, so
# the two outputs align by position. The agent's code never runs here; the agent
# workspace is never mounted into this (reference) image.
#
# Takes no args (the responder is baked in the image, not a workspace).
# Env:   METABENCH_INPUTS (seeded inputs.json), METABENCH_OUT (truth.json)
set -euo pipefail

: "${METABENCH_INPUTS:?METABENCH_INPUTS env var required}"
: "${METABENCH_OUT:?METABENCH_OUT env var required}"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REF=/opt/rxref/rx_ref_solve

if [[ ! -x "${REF}" ]]; then
  echo "[oracle] ${REF} missing — this track requires the docker reference image (do not use --no-docker)" >&2
  exit 2
fi

echo "[oracle] tevador RandomX C++ responder — computing truth over seeded inputs" >&2
exec python3 "${SCRIPT_DIR}/respond.py" "${REF}"
