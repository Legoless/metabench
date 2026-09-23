"""Compute step for the Astropy separability judge.

The agent's astropy/modeling/separable.py has already been copied over the
installed astropy package (see run.sh). This process imports it, so run.sh
starts it without the grader's METABENCH_* environment. It runs the prompt's
separability_matrix examples through the real modeling stack and writes only
the raw matrices (or the error each case raised) to the path in argv[1]. It
holds no expected values; check.py compares them.
"""
import json
import sys

out_path = sys.argv[1]

import numpy as np
from astropy.modeling import models as m
from astropy.modeling.separable import separability_matrix

cm = m.Linear1D(10) & m.Linear1D(5)
cases = [
    ("diagonal-pair", m.Linear1D(10) & m.Linear1D(5)),
    ("flat-projection", m.Pix2Sky_TAN() & m.Linear1D(10) & m.Linear1D(5)),
    ("nested-projection", m.Pix2Sky_TAN() & cm),
    ("nested-linear", m.Linear1D(1) & (m.Linear1D(10) & m.Linear1D(5))),
    ("nested-both-sides", (m.Linear1D(1) & m.Linear1D(2)) & (m.Linear1D(3) & m.Linear1D(4))),
]

results = {}
for name, model in cases:
    try:
        results[name] = {"matrix": np.asarray(separability_matrix(model)).tolist()}
    except Exception as exc:
        results[name] = {"error": f"{type(exc).__name__}: {exc}"}

with open(out_path, "w", encoding="utf-8") as f:
    json.dump(results, f)
