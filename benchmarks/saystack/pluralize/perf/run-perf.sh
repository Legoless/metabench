#!/usr/bin/env bash
# Performance runner for saystack/pluralize. Builds the harness against the
# AGENT's Pluralize.swift and times Pluralize.apply over a fixed public word
# batch, writing words/second (as hashes_per_second) + per-second samples.
#
# Args:  $1  agent workspace path (the Saystack checkout)
# Env:   METABENCH_OUT, METABENCH_PERF_DURATION (default 10), METABENCH_PERF_WARMUP (default 2)
set -euo pipefail

WORKSPACE="${1:?workspace path required}"
OUT="${METABENCH_OUT:?METABENCH_OUT env var required}"
DURATION="${METABENCH_PERF_DURATION:-10}"
WARMUP="${METABENCH_PERF_WARMUP:-2}"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HARNESS="${SCRIPT_DIR}/../harness"
SRC="${WORKSPACE}/Code/Extensions/Core/Pluralize.swift"
[[ -f "${SRC}" ]] || { echo "[perf] agent file missing: ${SRC}" >&2; exit 1; }

BUILD="$(mktemp -d)"; trap 'rm -rf "${BUILD}"' EXIT
cp -a "${HARNESS}/." "${BUILD}/"
cp "${SRC}" "${BUILD}/Sources/MetabenchHarness/Pluralize.swift"
cd "${BUILD}"
swift build -c release --product MetabenchHarness >&2
.build/release/MetabenchHarness perf "${OUT}" --duration "${DURATION}" --warmup "${WARMUP}"
