#!/usr/bin/env bash
set -euo pipefail

WORKSPACE="${METABENCH_WORKSPACE:?METABENCH_WORKSPACE env var required}"
OUT="${METABENCH_OUT:?METABENCH_OUT env var required}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "${TMP}"' EXIT
RESPONSES="${TMP}/responses.json"
# The compute step links agent-authored code, so it must never see the answers.
# Hand it an expected-stripped view; the grader below keeps the full fixtures.
INPUTS="${TMP}/inputs.json"
swift "${SCRIPT_DIR}/strip_answers.swift" "${SCRIPT_DIR}/fixtures.json" "${INPUTS}" >&2

cd "${WORKSPACE}"
swift build -c release --product MetabenchHarness >&2
env -u METABENCH_OUT -u METABENCH_INPUTS -u METABENCH_WORKSPACE \
  .build/release/MetabenchHarness "${INPUTS}" "${RESPONSES}" randomx

METABENCH_OUT="${OUT}" swift "${SCRIPT_DIR}/judge.swift" "${SCRIPT_DIR}/fixtures.json" "${RESPONSES}"
