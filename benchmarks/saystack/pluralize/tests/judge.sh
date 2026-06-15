#!/usr/bin/env bash
# Judge runner for saystack/pluralize — runs in the TRUSTED container (truth
# present, agent workspace ABSENT). Compares the agent's raw outputs against the
# reference-computed truth over the SAME seeded inputs.json, by position.
#
# Env:   METABENCH_OUT (test-result.json), METABENCH_RESPONSES (outputs.json),
#        METABENCH_TRUTH (truth.json)
set -euo pipefail

: "${METABENCH_OUT:?METABENCH_OUT env var required}"
: "${METABENCH_RESPONSES:?METABENCH_RESPONSES env var required}"
: "${METABENCH_TRUTH:?METABENCH_TRUTH env var required}"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
python3 "${SCRIPT_DIR}/judge.py"
