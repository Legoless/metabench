#!/usr/bin/env bash
set -euo pipefail

WORKSPACE="${1:?workspace path required}"
: "${METABENCH_OUT:?METABENCH_OUT env var required}"

if [[ ! -f "${WORKSPACE}/paths.json" ]]; then
  echo "paths.json was not produced" >&2
  exit 2
fi

cp "${WORKSPACE}/paths.json" "${METABENCH_OUT}"
