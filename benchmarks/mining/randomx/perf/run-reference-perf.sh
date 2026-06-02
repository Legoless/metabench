#!/usr/bin/env bash
# Reference perf for mining/randomx — Swift-to-Swift baseline.
#
# Builds and runs the reference Swift package's MetabenchPerf — the SAME driver
# (run-perf.sh) the agent's workspace uses — so the agent's RandomX and this
# reference are measured by byte-identical timing code. The reference Solution is
# a thin wrapper over MiningKit's RandomX (rx/0, light mode); MiningKit's
# Linux-compatible backend builds in the swift:6.1-jammy container, so the
# baseline is Swift, not the tevador C++ library it used to be.
#
# MiningKit is never baked into the image or committed to the repo: it is mounted
# at $METABENCH_MININGKIT_PATH (/miningkit in docker, the operator's checkout on
# the host). In docker the reference build runs OFFLINE (--network=none);
# swift-crypto / swift-asn1 come from the image's warmed SwiftPM cache (their pins
# match the agent workspace, so the warm covers both).
#
# Args:  $1  reference workspace path (a Swift package whose Solution wraps MiningKit)
# Env:   METABENCH_OUT, METABENCH_PERF_DURATION (default 10), METABENCH_PERF_WARMUP (default 2),
#        METABENCH_MININGKIT_PATH (path to a MiningKit checkout; /miningkit in docker)

set -euo pipefail

WORKSPACE="${1:?reference workspace path required}"
: "${METABENCH_OUT:?METABENCH_OUT env var required}"
MININGKIT="${METABENCH_MININGKIT_PATH:?METABENCH_MININGKIT_PATH must point to a MiningKit checkout (mounted at /miningkit in docker)}"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if [[ ! -f "${MININGKIT}/Package.swift" ]]; then
  echo "[reference] MiningKit not found at ${MININGKIT} (Package.swift missing) — set METABENCH_MININGKIT_PATH" >&2
  exit 2
fi

echo "[reference] MiningKit Swift RandomX (rx/0, light mode) on $(uname -m) — Swift-vs-Swift baseline" >&2

# Build in a clean throwaway copy: never write .build into the (shared) reference
# dir, and never collide with a host-built (macOS) .build under the same path.
BUILD_DIR="$(mktemp -d)"
trap 'rm -rf "${BUILD_DIR}"' EXIT
cp -a "${WORKSPACE}/Package.swift" "${WORKSPACE}/Sources" "${BUILD_DIR}/"
[[ -f "${WORKSPACE}/Package.resolved" ]] && cp -a "${WORKSPACE}/Package.resolved" "${BUILD_DIR}/"

# Delegate to the identical perf driver the agent uses, against the copy.
exec "${SCRIPT_DIR}/run-perf.sh" "${BUILD_DIR}"
