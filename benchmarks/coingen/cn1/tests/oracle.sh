#!/usr/bin/env bash
# Oracle runner for coingen/cn1 — computes the TRUSTED truth for the
# reference-as-oracle correctness path. Runs in the TRUSTED reference image (the
# agent's code is absent; the agent workspace is never mounted here).
#
# Uses the canonical Monero CryptoNight prebaked at /opt/cnref/cnperf (built
# portable and self-verified against the committed XMRig cn/0+cn/1 vectors at
# image-build time) — no MiningKit and no workspace needed. The algorithm is
# hardcoded below, so this takes no arguments.
#
# Env:  METABENCH_INPUTS (seeded inputs.json), METABENCH_OUT (truth.json)
set -euo pipefail

: "${METABENCH_INPUTS:?METABENCH_INPUTS env var required}"
: "${METABENCH_OUT:?METABENCH_OUT env var required}"

if [[ ! -x /opt/cnref/cnperf ]]; then
  echo "[oracle] /opt/cnref/cnperf missing — this track requires the docker reference image" >&2
  exit 2
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
exec python3 "${SCRIPT_DIR}/oracle.py" cn/1
