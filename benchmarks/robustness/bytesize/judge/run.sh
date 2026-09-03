#!/usr/bin/env bash
set -euo pipefail

WORKSPACE="${METABENCH_WORKSPACE:?METABENCH_WORKSPACE env var required}"
OUT="${METABENCH_OUT:?METABENCH_OUT env var required}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "${TMP}"' EXIT
RESPONSES="${TMP}/responses.json"

cd "${WORKSPACE}"
echo "[build] bash build.sh" >&2
bash build.sh >&2
if [[ ! -x ./solve ]]; then
  echo "build.sh did not produce an executable ./solve" >&2
  exit 2
fi

# $METABENCH_INPUTS comes from metabench and is already answers-stripped.
METABENCH_OUT="${RESPONSES}" \
node "${SCRIPT_DIR}/respond.cjs" "$(pwd)/solve"

METABENCH_OUT="${OUT}" node "${SCRIPT_DIR}/judge.cjs" "${SCRIPT_DIR}/fixtures.json" "${RESPONSES}"
