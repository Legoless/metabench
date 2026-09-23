#!/bin/sh
set -eu

# Behavioral judge: build the agent's overlaid Anko checkout with a checker that
# runs default-argument scripts through the real parser + VM, rather than
# grepping the source for reference identifiers.
WORKSPACE="${METABENCH_WORKSPACE:?METABENCH_WORKSPACE env var required}"
OUT="${METABENCH_OUT:?METABENCH_OUT env var required}"
SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "${TMP}"' EXIT
RESULTS="${TMP}/results.json"

# Drop the checker into the agent's module so its github.com/mattn/anko/*
# imports resolve to the agent's local packages, then run it offline. It links
# agent code, so it runs without the grader's env and only records raw results.
CHECK_DIR="${WORKSPACE}/metabench_check"
mkdir -p "${CHECK_DIR}"
cp "${SCRIPT_DIR}/anko_check.go" "${CHECK_DIR}/main.go"

cd "${WORKSPACE}"
# A build/run failure means the agent's files do not compile or the checker
# could not execute. The grader then finds no results and scores completion 0
# rather than letting a non-zero exit read as an infra error.
if ! env -u METABENCH_OUT -u METABENCH_INPUTS -u METABENCH_WORKSPACE \
  GOPROXY=off GOFLAGS=-mod=mod go run ./metabench_check "${RESULTS}"; then
  echo "[judge] agent module failed to build/run" >&2
fi

# The trusted grader holds the expected values and runs outside the agent's
# module, so it writes $METABENCH_OUT last.
cd "${TMP}"
METABENCH_OUT="${OUT}" GOPROXY=off go run "${SCRIPT_DIR}/grade.go" "${RESULTS}"
