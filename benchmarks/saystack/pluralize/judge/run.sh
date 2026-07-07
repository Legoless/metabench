#!/usr/bin/env bash
set -euo pipefail

WORKSPACE="${METABENCH_WORKSPACE:?METABENCH_WORKSPACE env var required}"
OUT="${METABENCH_OUT:?METABENCH_OUT env var required}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HARNESS="${SCRIPT_DIR}/harness"
SRC="${WORKSPACE}/Code/Extensions/Core/Pluralize.swift"
TMP="$(mktemp -d)"
trap 'rm -rf "${TMP}"' EXIT
BUILD="${TMP}/build"
RESPONSES="${TMP}/responses.json"

[[ -f "${SRC}" ]] || { echo "[judge] agent file missing: ${SRC}" >&2; exit 1; }
mkdir -p "${BUILD}"
cp -a "${HARNESS}/." "${BUILD}/"
cp "${SRC}" "${BUILD}/Sources/MetabenchHarness/Pluralize.swift"
cd "${BUILD}"
swift build -c release --product MetabenchHarness >&2
.build/release/MetabenchHarness respond "${SCRIPT_DIR}/fixtures.json" "${RESPONSES}" pluralize

METABENCH_OUT="${OUT}" swift "${SCRIPT_DIR}/judge.swift" "${SCRIPT_DIR}/fixtures.json" "${RESPONSES}"
