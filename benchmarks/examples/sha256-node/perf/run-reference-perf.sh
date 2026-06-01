#!/usr/bin/env bash
# Reference perf for the examples/ suite.
#
# Builds the reference solution (reference/python/solution/build.sh) in a TEMP
# dir — never in the mounted, read/write reference dir, so the reference workspace
# fingerprint stays stable and no build artifacts leak onto the host — then times
# it with the SAME shared frozen driver used for the agent.
#
# Args:  $1  reference workspace path (the reference/<track> dir)
# Env:   METABENCH_OUT, METABENCH_PERF_DURATION (default 10), METABENCH_PERF_WARMUP (default 2)

set -euo pipefail

REF_WS="${1:?reference workspace path required}"
: "${METABENCH_OUT:?METABENCH_OUT env var required}"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BENCHMARK_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
SHARED="$(cd "${BENCHMARK_DIR}/../_shared" && pwd)"

TMP="$(mktemp -d)"
trap 'rm -rf "${TMP}"' EXIT

cp "${REF_WS}/solution/build.sh" "${TMP}/build.sh"
cd "${TMP}"
echo "[reference] building reference solution in ${TMP}" >&2
bash build.sh >&2
if [[ ! -x ./solve ]]; then
  echo "reference build.sh did not produce an executable ./solve" >&2
  exit 2
fi

python3 "${SHARED}/perf.py" "$(pwd)/solve"
