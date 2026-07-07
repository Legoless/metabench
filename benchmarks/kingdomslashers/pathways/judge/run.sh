#!/usr/bin/env bash
set -euo pipefail

WORKSPACE="${METABENCH_WORKSPACE:?METABENCH_WORKSPACE env var required}"
OUT="${METABENCH_OUT:?METABENCH_OUT env var required}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RESPONSES="${WORKSPACE}/paths.json"

METABENCH_OUT="${OUT}" node "${SCRIPT_DIR}/judge.cjs" "${SCRIPT_DIR}/expected-paths.json" "${RESPONSES}"
