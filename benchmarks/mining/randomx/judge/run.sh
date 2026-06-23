#!/usr/bin/env bash
set -euo pipefail

WORKSPACE="${1:?workspace path required}"
OUT="${METABENCH_OUT:?METABENCH_OUT env var required}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "${TMP}"' EXIT
RESPONSES="${TMP}/responses.json"

cd "${WORKSPACE}"
swift build -c release --product MetabenchHarness >&2
.build/release/MetabenchHarness "${SCRIPT_DIR}/fixtures.json" "${RESPONSES}" randomx

METABENCH_OUT="${OUT}" python3 "${SCRIPT_DIR}/judge.py" "${SCRIPT_DIR}/fixtures.json" "${RESPONSES}"
