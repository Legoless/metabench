#!/usr/bin/env python3
# Respond driver for the examples/ suite (runs in the ISOLATED container).
#
#   respond.py <solve_executable>
#
# Reads the inputs-only fixtures from $METABENCH_INPUTS (expected values stripped),
# runs `solve hash <key_hex>` per group feeding the input_hex lines on stdin, and
# writes the raw outputs to $METABENCH_OUT. It performs NO comparison — judging
# happens later in a trusted step that the agent's code never touches.

import json
import os
import subprocess
import sys

GROUP_TIMEOUT = 300  # seconds per key group



# The child is agent-authored code. Strip metabench's own variables from its
# environment so it cannot read the answer key ($METABENCH_INPUTS) or the
# grader's output path ($METABENCH_OUT) instead of computing the answer.
def agent_env():
    return {k: v for k, v in os.environ.items() if not k.startswith("METABENCH_")}

def main() -> int:
    inputs_path = os.environ["METABENCH_INPUTS"]
    out_path = os.environ["METABENCH_OUT"]
    solve = sys.argv[1]
    data = json.load(open(inputs_path))

    out_groups = []
    for g in data.get("groups", []):
        key_hex = g["key_hex"]
        vectors = g["vectors"]
        stdin = "".join(v["input_hex"].strip() + "\n" for v in vectors)
        outlines = []
        err = None
        try:
            p = subprocess.run(
                [solve, "hash", key_hex],
                input=stdin, capture_output=True, text=True, timeout=GROUP_TIMEOUT,
                env=agent_env(),
            )
            outlines = [ln.strip() for ln in p.stdout.splitlines() if ln.strip()]
            if p.returncode != 0:
                err = f"solve exited {p.returncode}"
        except subprocess.TimeoutExpired:
            err = "solve timed out"
        except Exception as e:  # missing executable, etc.
            err = f"solve failed: {e}"
        if err:
            sys.stderr.write(f"[respond] group '{g['name']}': {err}\n")
        ov = [
            {"name": v["name"], "output_hex": (outlines[i].lower() if i < len(outlines) else "")}
            for i, v in enumerate(vectors)
        ]
        out_groups.append({"name": g["name"], "vectors": ov})

    json.dump({"groups": out_groups}, open(out_path, "w"), indent=2)
    n = sum(len(g["vectors"]) for g in out_groups)
    sys.stderr.write(f"[respond] wrote {n} outputs\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
