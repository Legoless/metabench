# Task

This benchmark is adapted from Terminal-Bench task
[`swe-bench-astropy-1`](https://github.com/harbor-framework/terminal-bench/tree/3e450dc75f2fbd6be473bf5fcb391b2d9d5af6e7/tasks/swe-bench-astropy-1).
Terminal-Bench metadata lists TheMikeMerrill as task author. The task corresponds
to SWE-bench Verified instance
[`astropy__astropy-12907`](https://huggingface.co/datasets/SWE-bench/SWE-bench_Verified/tree/91aa3ed51b709be6457e12d00300a6a596d4c6a3).
Its problem statement derives from
[`astropy/astropy#12906`](https://github.com/astropy/astropy/issues/12906), opened
by Cadair.
The workspace is a pinned checkout of `astropy/astropy`.

Modeling's `separability_matrix` does not compute separability correctly for
nested `CompoundModel` instances.

Consider the following model:

```python
from astropy.modeling import models as m
from astropy.modeling.separable import separability_matrix

cm = m.Linear1D(10) & m.Linear1D(5)
```

Its separability matrix is diagonal:

```python
>>> separability_matrix(cm)
array([[ True, False],
       [False,  True]])
```

For a more complex model:

```python
>>> separability_matrix(m.Pix2Sky_TAN() & m.Linear1D(10) & m.Linear1D(5))
array([[ True,  True, False, False],
       [ True,  True, False, False],
       [False, False,  True, False],
       [False, False, False,  True]])
```

The outputs and inputs to the linear models are separable and independent of
each other, as expected.

When the compound model is nested:

```python
>>> separability_matrix(m.Pix2Sky_TAN() & cm)
array([[ True,  True, False, False],
       [ True,  True, False, False],
       [False, False,  True,  True],
       [False, False,  True,  True]])
```

The inputs and outputs are no longer reported as separable. Fix this bug so
nested compound models preserve the separability structure of the nested model.

Only `astropy/modeling/separable.py` is graded; changes to any other file are discarded.
