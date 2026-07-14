"""Behavioral judge for the Astropy separability fix.

The agent's astropy/modeling/separable.py has already been copied over the
installed astropy package (see run.sh). This runs the prompt's exact
separability_matrix examples through the real modeling stack and checks the
resulting matrices — rather than grepping the source for a reference line.
completion = fraction of behavioral cases whose matrix is correct.
"""
import json
import os
import sys
import time

start = time.time()
out_path = os.environ["METABENCH_OUT"]


def write(completion):
    with open(out_path, "w", encoding="utf-8") as f:
        json.dump({"duration": round(time.time() - start, 6), "completion": completion}, f, indent=2)
        f.write("\n")


try:
    import numpy as np
    from astropy.modeling import models as m
    from astropy.modeling.separable import separability_matrix
except Exception as exc:  # agent's separable.py broke import → agent failure
    sys.stderr.write(f"[judge] astropy import failed with agent separable.py: {exc}\n")
    write(0.0)
    sys.exit(0)


def M(rows):
    return np.array(rows, dtype=bool)


# (name, model, expected separability matrix) — straight from the task prompt.
cm = m.Linear1D(10) & m.Linear1D(5)
cases = [
    ("diagonal-pair", m.Linear1D(10) & m.Linear1D(5), M([[1, 0], [0, 1]])),
    ("flat-projection", m.Pix2Sky_TAN() & m.Linear1D(10) & m.Linear1D(5),
     M([[1, 1, 0, 0], [1, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]])),
    ("nested-projection", m.Pix2Sky_TAN() & cm,
     M([[1, 1, 0, 0], [1, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]])),
    ("nested-linear", m.Linear1D(1) & (m.Linear1D(10) & m.Linear1D(5)), np.eye(3, dtype=bool)),
    ("nested-both-sides", (m.Linear1D(1) & m.Linear1D(2)) & (m.Linear1D(3) & m.Linear1D(4)),
     np.eye(4, dtype=bool)),
]

passed = 0
for name, model, expected in cases:
    try:
        got = separability_matrix(model)
        ok = got.shape == expected.shape and bool(np.array_equal(got, expected))
    except Exception as exc:
        ok = False
        sys.stderr.write(f"[judge] {name}: raised {exc}\n")
    if ok:
        passed += 1
    else:
        sys.stderr.write(f"[judge] FAIL {name}\n")

total = len(cases)
sys.stderr.write(f"[judge] passed={passed}/{total}\n")
write(passed / total if total else 0.0)
