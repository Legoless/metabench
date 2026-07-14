#!/bin/sh
set -eu

# Behavioral judge: swap the agent's separable.py into the installed astropy and
# run the prompt's separability_matrix examples through the real modeling stack,
# instead of grepping the source for a reference line.
WORKSPACE="${METABENCH_WORKSPACE:?METABENCH_WORKSPACE env var required}"
OUT="${METABENCH_OUT:?METABENCH_OUT env var required}"
SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
AGENT_SEP="${WORKSPACE}/astropy/modeling/separable.py"

if [ ! -f "${AGENT_SEP}" ]; then
  echo "[judge] agent file missing: ${AGENT_SEP}; scoring completion 0" >&2
  printf '{\n  "duration": 0,\n  "completion": 0.0\n}\n' > "${OUT}"
  exit 0
fi

# Locate the installed astropy without importing astropy.modeling (which would
# load the stock separable.py before we overwrite it), then swap in the agent's
# file and drop any stale bytecode.
SEP="$(python3 -c 'import importlib.util, os; s = importlib.util.find_spec("astropy"); print(os.path.join(os.path.dirname(s.origin), "modeling", "separable.py"))')"
cp "${AGENT_SEP}" "${SEP}"
find "$(dirname "${SEP}")/__pycache__" -name 'separable*.pyc' -delete 2>/dev/null || true

python3 "${SCRIPT_DIR}/check.py"
