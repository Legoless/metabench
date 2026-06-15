#!/usr/bin/env bash
# Oracle for saystack/pluralize — computes the TRUSTED truth for the
# reference-as-oracle correctness path. Builds the SAME harness against the
# REFERENCE baseline Pluralize.swift (the unmodified Saystack version) and runs it
# over the SAME seeded inputs.json, so the truth is the baseline's own output, not
# a committed answer key. The agent's code never runs here.
#
# Args:  $1  reference workspace path (reference/swift, holding Pluralize.swift)
# Env:   METABENCH_INPUTS (seeded inputs.json), METABENCH_OUT (truth.json)
set -euo pipefail

WORKSPACE="${1:?reference workspace path required}"
: "${METABENCH_INPUTS:?METABENCH_INPUTS env var required}"
: "${METABENCH_OUT:?METABENCH_OUT env var required}"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HARNESS="${SCRIPT_DIR}/../harness"
SRC="${WORKSPACE}/Pluralize.swift"
[[ -f "${SRC}" ]] || { echo "[oracle] reference file missing: ${SRC}" >&2; exit 2; }

BUILD="$(mktemp -d)"; trap 'rm -rf "${BUILD}"' EXIT
cp -a "${HARNESS}/." "${BUILD}/"
cp "${SRC}" "${BUILD}/Sources/MetabenchHarness/Pluralize.swift"
cd "${BUILD}"
swift build -c release --product MetabenchHarness >&2
.build/release/MetabenchHarness respond "${METABENCH_INPUTS}" "${METABENCH_OUT}" pluralize
