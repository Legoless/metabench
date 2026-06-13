# examples/ — single-language Docker benchmark templates

Minimal, runnable benchmarks that demonstrate metabench's **per-benchmark Docker
toolchain**: each task implements the same tiny *iterated-SHA-256* kernel in one
language, inside its own pinned image, and is graded on the standard three axes
(correctness, performance, cost). They double as copy-paste templates for adding
non-Swift benchmarks.

| Task            | Image              | Solution language |
|-----------------|--------------------|-------------------|
| `sha256-node`   | `node:22-slim`     | JavaScript        |
| `sha256-ruby`   | `ruby:3.3-slim`    | Ruby              |
| `sha256-python` | `python:3.12-slim` | Python            |

## The kernel

`solve hash <key_hex>` reads `input_hex` lines on stdin and, for each, writes the
64-hex digest of `SHA256` applied **K = 4096** times to `key_bytes || input_bytes`
(see each task's `prompt.md`). Fixtures are language-independent and shared at
`_shared/parity-fixtures.json`; the respond/judge + perf drivers are per-task
Python (`tests/{respond.py,judge.py}`, `perf/perf.py`) — the harness language is
independent of the solution language, so each image also carries `python3`.

## Run

```sh
# echo copies the reference solution -> expect 10/10 and ratio ~1.0x
./bin/metabench.js run --harness echo --benchmark examples/sha256-python

# a real agent run
./bin/metabench.js run --harness claude-code --benchmark examples/sha256-node --model sonnet
```

## What each task ships

- `Dockerfile` — the pinned per-task image (+ `python3` for the Python drivers).
- `benchmark.json` — manifest with a `docker` block (`enabled: true`).
- `prompt.md` — the task handed to the agent.
- `workspace/<track>/build.sh` — stub the agent replaces (must emit an executable `solve`).
- `reference/<track>/solution/build.sh` — self-contained reference; both the perf
  baseline and `echo`'s known-good copy.
- `tests/respond.sh` — isolated step: builds the agent's `solve` and runs it over
  the inputs-only fixtures (`$METABENCH_INPUTS`), writing raw outputs.
- `tests/judge.sh` — trusted step: compares those outputs against `expected_hex`.
- `perf/run-perf.sh`, `perf/run-reference-perf.sh` — thin wrappers around the
  per-task `perf/perf.py` driver.

> **Note:** absolute throughput here is IPC-bound (a sub-millisecond kernel behind
> a pipe), so it is *not* a real hash rate — the meaningful number is the **ratio**
> vs. the in-image reference (~1.0x expected). These tasks exercise the pipeline,
> not algorithmic difficulty.
