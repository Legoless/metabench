#!/usr/bin/env bash
# Respond runner for saystack/pluralize — runs in the ISOLATED container (no
# reference, no expected outputs). Builds the harness against the AGENT's
# Pluralize.swift (extracted from the Saystack workspace) and runs it over the
# seeded inputs-only fixtures, emitting raw outputs to METABENCH_OUT. No judging.
#
# Args:  $1  agent workspace path (the Saystack checkout, history-erased)
# Env:   METABENCH_OUT (outputs.json), METABENCH_INPUTS (inputs-only fixtures)
set -euo pipefail

WORKSPACE="${1:?workspace path required}"
: "${METABENCH_OUT:?METABENCH_OUT env var required}"
: "${METABENCH_INPUTS:?METABENCH_INPUTS env var required}"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HARNESS="${SCRIPT_DIR}/../harness"
SRC="${WORKSPACE}/Code/Extensions/Core/Pluralize.swift"
[[ -f "${SRC}" ]] || { echo "[respond] agent file missing: ${SRC}" >&2; exit 1; }

# Build in a throwaway copy: harness skeleton + the agent's single file compiled
# into the same target (so the internal Pluralize.apply is callable). Offline.
BUILD="$(mktemp -d)"; trap 'rm -rf "${BUILD}"' EXIT
cp -a "${HARNESS}/." "${BUILD}/"
cp "${SRC}" "${BUILD}/Sources/MetabenchHarness/Pluralize.swift"
cd "${BUILD}"
swift build -c release --product MetabenchHarness >&2
.build/release/MetabenchHarness respond "${METABENCH_INPUTS}" "${METABENCH_OUT}" pluralize
