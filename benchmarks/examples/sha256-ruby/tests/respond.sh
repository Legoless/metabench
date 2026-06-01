#!/usr/bin/env bash
# Respond runner for the examples/ suite — runs in the ISOLATED container (no
# reference, no fixtures-with-expected). Builds the agent's solution and runs it
# over the inputs-only fixtures (METABENCH_INPUTS), emitting raw outputs to
# METABENCH_OUT. NO judging happens here.
#
# Args:  $1  workspace path (contains the agent's build.sh)
# Env:   METABENCH_OUT (outputs.json), METABENCH_INPUTS (inputs-only fixtures)
set -euo pipefail

WORKSPACE="${1:?workspace path required}"
: "${METABENCH_OUT:?METABENCH_OUT env var required}"
: "${METABENCH_INPUTS:?METABENCH_INPUTS env var required}"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

cd "${WORKSPACE}"
echo "[build] bash build.sh" >&2
bash build.sh >&2
if [[ ! -x ./solve ]]; then
  echo "build.sh did not produce an executable ./solve" >&2
  exit 2
fi

python3 "${SCRIPT_DIR}/respond.py" "$(pwd)/solve"
