#!/usr/bin/env bash
set -euo pipefail

WORKSPACE="${1:?workspace path required}"
OUT="${METABENCH_OUT:?METABENCH_OUT env var required}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RESPONSES="${WORKSPACE}/paths.json"

METABENCH_OUT="${OUT}" python3 "${SCRIPT_DIR}/judge.py" "${SCRIPT_DIR}/expected-paths.json" "${RESPONSES}"
