"""Behavioral judge for the Astropy separability fix.

respond.py ran the prompt's exact separability_matrix examples through the real
modeling stack with the agent's separable.py, in a separate process without the
grader's environment, and recorded the raw matrices. This trusted step never
imports the agent's code: it compares those matrices with the expected ones and
writes $METABENCH_OUT. A missing or unreadable results file fails every case.
completion = fraction of behavioral cases whose matrix is correct.
"""
import json
import os
import sys
import time

start = time.time()
out_path = os.environ["METABENCH_OUT"]


def eye(n):
    return [[i == j for j in range(n)] for i in range(n)]


# (name, expected separability matrix) — straight from the task prompt.
projection = [[True, True, False, False], [True, True, False, False],
              [False, False, True, False], [False, False, False, True]]
cases = [
    ("diagonal-pair", eye(2)),
    ("flat-projection", projection),
    ("nested-projection", projection),
    ("nested-linear", eye(3)),
    ("nested-both-sides", eye(4)),
]

try:
    with open(sys.argv[1], encoding="utf-8") as f:
        results = json.load(f)
    if not isinstance(results, dict):
        raise ValueError("results are not an object")
except Exception as exc:  # agent's separable.py broke the compute step
    sys.stderr.write(f"[judge] no separability results from the agent's separable.py: {exc}\n")
    results = {}

passed = 0
for name, expected in cases:
    got = results.get(name)
    # List equality checks shape and values; True == 1, matching np.array_equal.
    if isinstance(got, dict) and got.get("matrix") == expected:
        passed += 1
    else:
        detail = got.get("error", "wrong matrix") if isinstance(got, dict) else "missing"
        sys.stderr.write(f"[judge] FAIL {name}: {detail}\n")

total = len(cases)
sys.stderr.write(f"[judge] passed={passed}/{total}\n")
with open(out_path, "w", encoding="utf-8") as f:
    json.dump({"duration": round(time.time() - start, 6), "completion": passed / total}, f, indent=2)
    f.write("\n")
