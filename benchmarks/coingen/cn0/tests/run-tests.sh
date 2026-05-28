#!/usr/bin/env bash
# Parity test runner for coingen/cn1.
#
# Args:
#   $1  workspace path (a Swift package whose Sources/Solution declares CryptoNightV0)
# Env:
#   METABENCH_OUT  path to write test-result JSON
#
# Builds the workspace package and runs MetabenchHarness against the shared
# parity fixtures filtered to algorithm cn/0.

set -euo pipefail

WORKSPACE="${1:?workspace path required}"
OUT="${METABENCH_OUT:?METABENCH_OUT env var required}"

# Resolve fixtures path relative to this script.
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BENCHMARK_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
FIXTURES="${BENCHMARK_DIR}/../_shared/parity-fixtures.json"

if [[ ! -f "${FIXTURES}" ]]; then
  echo "fixtures not found: ${FIXTURES}" >&2
  exit 2
fi

cd "${WORKSPACE}"

# Build in release for parity (release optimizations can surface bugs).
swift build -c release --product MetabenchHarness >&2

# Run the harness, passing the fixture file and the output path.
.build/release/MetabenchHarness "${FIXTURES}" "${OUT}" "cn/0"
