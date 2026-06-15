#!/usr/bin/env bash
# Reference perf for saystack/pluralize — Swift-vs-Swift baseline. Builds the SAME
# harness/perf driver against the REFERENCE baseline Pluralize.swift (unmodified
# Saystack), so the agent's rewrite and this baseline are timed by byte-identical
# code. Runs OFFLINE (no SwiftPM deps).
#
# Args:  $1  reference workspace path (reference/swift, holding Pluralize.swift)
# Env:   METABENCH_OUT, METABENCH_PERF_DURATION (default 10), METABENCH_PERF_WARMUP (default 2)
set -euo pipefail

WORKSPACE="${1:?reference workspace path required}"
OUT="${METABENCH_OUT:?METABENCH_OUT env var required}"
DURATION="${METABENCH_PERF_DURATION:-10}"
WARMUP="${METABENCH_PERF_WARMUP:-2}"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HARNESS="${SCRIPT_DIR}/../harness"
SRC="${WORKSPACE}/Pluralize.swift"
[[ -f "${SRC}" ]] || { echo "[reference] baseline file missing: ${SRC}" >&2; exit 2; }

BUILD="$(mktemp -d)"; trap 'rm -rf "${BUILD}"' EXIT
cp -a "${HARNESS}/." "${BUILD}/"
cp "${SRC}" "${BUILD}/Sources/MetabenchHarness/Pluralize.swift"
cd "${BUILD}"
swift build -c release --product MetabenchHarness >&2
.build/release/MetabenchHarness perf "${OUT}" --duration "${DURATION}" --warmup "${WARMUP}"
