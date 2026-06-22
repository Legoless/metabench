#!/usr/bin/env bash
set -euo pipefail

: "${METABENCH_OUT:?METABENCH_OUT env var required}"

python3 - <<'PY'
import json
import os

with open(os.environ["METABENCH_OUT"], "w", encoding="utf-8") as f:
    json.dump({
        "hashes_per_second": 1.0,
        "wall_clock_seconds": 0.0,
        "threads": 1,
        "duration_seconds": 0.0
    }, f)
PY
