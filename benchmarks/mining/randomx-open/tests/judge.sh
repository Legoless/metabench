#!/usr/bin/env bash
# Judge runner for mining/randomx-open — runs in the TRUSTED container (truth
# present, agent workspace ABSENT). Compares the raw outputs from the respond step
# against the reference-computed truth (tests/oracle.sh) over the SAME seeded
# inputs.json.
#
# Env:   METABENCH_OUT (test-result.json), METABENCH_RESPONSES (outputs.json),
#        METABENCH_TRUTH (truth.json, the reference's output over the seeded inputs)
set -euo pipefail

: "${METABENCH_OUT:?METABENCH_OUT env var required}"
: "${METABENCH_RESPONSES:?METABENCH_RESPONSES env var required}"
: "${METABENCH_TRUTH:?METABENCH_TRUTH env var required}"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

python3 "${SCRIPT_DIR}/judge.py"
