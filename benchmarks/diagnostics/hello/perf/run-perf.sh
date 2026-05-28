#!/usr/bin/env bash
# No real perf for the hello diagnostic. Writes constants so the framework
# can populate the perf axes consistently.

set -euo pipefail

WORKSPACE="${1:?workspace path required}"
OUT="${METABENCH_OUT:?METABENCH_OUT env var required}"

if [[ "${WORKSPACE}" == *"/reference/"* ]]; then
  HPS=1000.0
else
  HPS=1000.0
fi

cat > "${OUT}" <<JSON
{
  "hashes_per_second": ${HPS},
  "wall_clock_seconds": 0.0,
  "threads": 1,
  "duration_seconds": 0.0
}
JSON
