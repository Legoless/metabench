#!/usr/bin/env bash
set -euo pipefail

WORKSPACE="${1:-${METABENCH_WORKSPACE:-/workspace}}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HARNESS="${SCRIPT_DIR}/harness"
SRC="${WORKSPACE}/Code/Extensions/Core/Pluralize.swift"
BUILD="$(mktemp -d)"
trap 'rm -rf "${BUILD}"' EXIT

[[ -f "${SRC}" ]] || { echo "[respond] agent file missing: ${SRC}" >&2; exit 1; }
cp -a "${HARNESS}/." "${BUILD}/"
cp "${SRC}" "${BUILD}/Sources/MetabenchHarness/Pluralize.swift"
cd "${BUILD}"
swift build -c release --product MetabenchHarness >&2
.build/release/MetabenchHarness respond "$METABENCH_INPUTS" "$METABENCH_OUT" pluralize
