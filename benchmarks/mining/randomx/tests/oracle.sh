#!/usr/bin/env bash
# Oracle driver for mining/randomx — computes the TRUSTED truth for the
# reference-as-oracle correctness path.
#
# Runs the REFERENCE Swift package's MetabenchHarness (the SAME compute driver the
# agent's respond step uses) over the SEEDED, per-run-random inputs.json, so the
# truth comes from MiningKit's RandomX (rx/0, light mode) — not from committed
# expected_hex. The agent's code never runs here; the agent workspace is never
# mounted into this (reference) image.
#
# MiningKit is never baked into the image or committed: it is mounted at
# $METABENCH_MININGKIT_PATH (/miningkit in docker, the operator's checkout on the
# host). The reference Solution is a thin wrapper over MiningKit's RandomX, so the
# truth this emits is byte-for-byte the canonical reference output.
#
# Args:  $1  reference workspace path (a Swift package whose Solution wraps MiningKit)
# Env:   METABENCH_INPUTS (seeded inputs.json), METABENCH_OUT (truth.json),
#        METABENCH_MININGKIT_PATH (path to a MiningKit checkout; /miningkit in docker)

set -euo pipefail

WORKSPACE="${1:?reference workspace path required}"
: "${METABENCH_INPUTS:?METABENCH_INPUTS env var required}"
: "${METABENCH_OUT:?METABENCH_OUT env var required}"
MININGKIT="${METABENCH_MININGKIT_PATH:?METABENCH_MININGKIT_PATH must point to a MiningKit checkout (mounted at /miningkit in docker)}"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if [[ ! -f "${MININGKIT}/Package.swift" ]]; then
  echo "[oracle] MiningKit not found at ${MININGKIT} (Package.swift missing) — set METABENCH_MININGKIT_PATH" >&2
  exit 2
fi

echo "[oracle] MiningKit Swift RandomX (rx/0, light mode) on $(uname -m) — computing truth over seeded inputs" >&2

# Build in a clean throwaway copy: never write .build into the (shared) reference
# dir, and never collide with a host-built (macOS) .build under the same path.
BUILD_DIR="$(mktemp -d)"
trap 'rm -rf "${BUILD_DIR}"' EXIT
cp -a "${WORKSPACE}/Package.swift" "${WORKSPACE}/Sources" "${BUILD_DIR}/"
[[ -f "${WORKSPACE}/Package.resolved" ]] && cp -a "${WORKSPACE}/Package.resolved" "${BUILD_DIR}/"

cd "${BUILD_DIR}"
swift build -c release --product MetabenchHarness >&2
.build/release/MetabenchHarness "${METABENCH_INPUTS}" "${METABENCH_OUT}" randomx
