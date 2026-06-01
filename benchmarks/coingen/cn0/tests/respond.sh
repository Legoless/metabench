#!/usr/bin/env bash
# Respond runner for coingen/cn1 — runs in the ISOLATED container (no reference,
# no fixtures-with-expected). Builds MetabenchHarness (which links the agent's
# Solution) and runs it over the inputs-only fixtures, emitting raw outputs to
# METABENCH_OUT. NO judging here.
#
# Args:  $1  workspace path (a Swift package whose Sources/Solution declares CryptoNightV0)
# Env:   METABENCH_OUT (outputs.json), METABENCH_INPUTS (inputs-only fixtures)
set -euo pipefail

WORKSPACE="${1:?workspace path required}"
: "${METABENCH_OUT:?METABENCH_OUT env var required}"
: "${METABENCH_INPUTS:?METABENCH_INPUTS env var required}"

cd "${WORKSPACE}"
swift build -c release --product MetabenchHarness >&2
.build/release/MetabenchHarness "${METABENCH_INPUTS}" "${METABENCH_OUT}" cn/0
