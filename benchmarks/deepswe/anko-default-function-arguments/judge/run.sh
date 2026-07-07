#!/bin/sh
set -eu

responses="${METABENCH_RESPONSES:?METABENCH_RESPONSES env var required}"
SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
go run "${SCRIPT_DIR}/judge.go" "$responses"
