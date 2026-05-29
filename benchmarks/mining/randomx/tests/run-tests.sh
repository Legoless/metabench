#!/usr/bin/env bash
# Parity test runner for mining/randomx.
#
# Args:
#   $1  workspace path (a Swift package whose Sources/Solution declares RandomX)
# Env:
#   METABENCH_OUT  path to write test-result JSON
#
# Builds the workspace package and runs MetabenchHarness against the shared
# RandomX parity fixtures.

set -euo pipefail

WORKSPACE="${1:?workspace path required}"
OUT="${METABENCH_OUT:?METABENCH_OUT env var required}"

# Resolve fixtures path relative to this script: <benchmark>/tests/.. -> <suite>/_shared.
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BENCHMARK_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
FIXTURES="${BENCHMARK_DIR}/../_shared/parity-fixtures.json"

if [[ ! -f "${FIXTURES}" ]]; then
  echo "fixtures not found: ${FIXTURES}" >&2
  exit 2
fi

cd "${WORKSPACE}"

# Build in release for parity (release optimizations can surface bugs, and the
# FP-heavy RandomX VM must be tested under the same codegen it ships with).
swift build -c release --product MetabenchHarness >&2

# Run the harness: <fixtures.json> <out.json> <algorithm>.
.build/release/MetabenchHarness "${FIXTURES}" "${OUT}" "randomx"
