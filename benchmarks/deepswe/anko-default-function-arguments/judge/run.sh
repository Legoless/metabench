#!/bin/sh
set -eu

# Behavioral judge: build the agent's overlaid Anko checkout with a checker that
# runs default-argument scripts through the real parser + VM, rather than
# grepping the source for reference identifiers.
WORKSPACE="${METABENCH_WORKSPACE:?METABENCH_WORKSPACE env var required}"
OUT="${METABENCH_OUT:?METABENCH_OUT env var required}"
SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"

# Drop the checker into the agent's module so its github.com/mattn/anko/*
# imports resolve to the agent's local packages, then run it offline.
CHECK_DIR="${WORKSPACE}/metabench_check"
mkdir -p "${CHECK_DIR}"
cp "${SCRIPT_DIR}/anko_check.go" "${CHECK_DIR}/main.go"

cd "${WORKSPACE}"
if GOPROXY=off GOFLAGS=-mod=mod go run ./metabench_check; then
  exit 0
fi

# A build/run failure means the agent's files do not compile or the checker
# could not execute — the agent's output failed to build. Score it zero rather
# than letting a non-zero exit read as an infra error.
echo "[judge] agent module failed to build/run; scoring completion 0" >&2
cat >"${OUT}" <<'JSON'
{
  "duration": 0,
  "completion": 0.0
}
JSON
