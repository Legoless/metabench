#!/usr/bin/env bash
set -euo pipefail

# Behavioral judge for the "optimize Pluralize without changing behavior" task.
# It builds BOTH the agent's file and the unmodified baseline, runs each over the
# same curated + per-run random fuzz words, and grades:
#   completion = output parity vs the freshly-computed baseline (not frozen fixtures)
#   score      = baseline/agent apply-loop speedup (the optimization actually asked for)
WORKSPACE="${METABENCH_WORKSPACE:?METABENCH_WORKSPACE env var required}"
OUT="${METABENCH_OUT:?METABENCH_OUT env var required}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HARNESS="${SCRIPT_DIR}/harness"
AGENT_SRC="${WORKSPACE}/Code/Extensions/Core/Pluralize.swift"
BASELINE_SRC="${SCRIPT_DIR}/baseline/Pluralize.swift"
FUZZ_COUNT="${METABENCH_PLURALIZE_FUZZ:-2000}"

[[ -f "${AGENT_SRC}" ]] || { echo "[judge] agent file missing: ${AGENT_SRC}" >&2; exit 1; }

TMP="$(mktemp -d)"
trap 'rm -rf "${TMP}"' EXIT

# Compile the fixed harness with a given Pluralize.swift copied in.
build() { # $1=pluralize-src  $2=build-dir
  mkdir -p "$2"
  cp -a "${HARNESS}/." "$2/"
  cp "$1" "$2/Sources/MetabenchHarness/Pluralize.swift"
  ( cd "$2" && swift build -c release --product MetabenchHarness >&2 )
}

# Baseline is trusted; a build failure there is an infra problem, so let it propagate.
build "${BASELINE_SRC}" "${TMP}/baseline"

# The agent's file is untrusted: if it does not compile with the driver, that is an
# agent failure — score it zero rather than reading as an infra error.
if ! build "${AGENT_SRC}" "${TMP}/agent"; then
  echo "[judge] agent Pluralize.swift failed to compile; scoring completion 0" >&2
  printf '{\n  "completion": 0.0,\n  "duration": 0\n}\n' > "${OUT}"
  exit 0
fi

BASELINE_BIN="${TMP}/baseline/.build/release/MetabenchHarness"
AGENT_BIN="${TMP}/agent/.build/release/MetabenchHarness"
INPUTS="${TMP}/inputs.json"
BASELINE_OUT="${TMP}/baseline_out.json"
AGENT_OUT="${TMP}/agent_out.json"

# Generate curated + per-run random fuzz once, then run both implementations over it.
"${BASELINE_BIN}" gen "${INPUTS}" "${FUZZ_COUNT}"
"${BASELINE_BIN}" respond "${INPUTS}" "${BASELINE_OUT}" pluralize
"${AGENT_BIN}" respond "${INPUTS}" "${AGENT_OUT}" pluralize
METABENCH_OUT="${OUT}" "${BASELINE_BIN}" grade "${BASELINE_OUT}" "${AGENT_OUT}"
