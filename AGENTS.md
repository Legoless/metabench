# metabench — agent guidance

Benchmark framework for AI agent harnesses and models. Runs a harness against a coding task, captures cost (wall-clock, tokens, dollars), then independently validates correctness (parity fixtures) and performance (vs reference impl).

## Layout

- `src/` — TypeScript source. Compiled to `dist/` via `npm run build`.
  - `cli.ts` — commander entry, `metabench run|list|report`
  - `runner/orchestrator.ts` — the pipeline
  - `adapters/` — pluggable harness adapters (interface in `types.ts`)
  - `benchmarks/` — manifest schema + discovery
  - `results/` — result schemas, writers, aggregation
  - `util/` — exec, env, fs helpers
- `benchmarks/` — pluggable benchmark folders. **Not import paths** — invoked via shell contract only.
- `results/` — per-run output, gitignored.
- `bin/metabench.js` — thin shim that loads `dist/cli.js`.

## Shell contracts

Test and perf scripts under each benchmark write JSON to `$METABENCH_OUT`. Exit code 0 = ran cleanly; non-zero = infra error (not a test failure).

- Test JSON: `{passed, failed, total, failures: [{name, expected, actual}], duration_seconds}`
- Perf JSON: `{hashes_per_second, wall_clock_seconds, threads, duration_seconds, samples?: number[]}`

By default these scripts run **inside a per-benchmark Docker container** built
from the benchmark's `Dockerfile` — use **any** base image (`swift:6.1-jammy`
for Swift, `node:22-slim`, `ruby:3.3-slim`, `python:3.12-slim`, …). The image is
chosen by a `docker` block on the manifest **or per-track**
(`track.docker ?? manifest.docker`), so one benchmark can run different tracks on
different toolchains. The workspace is mounted at `/workspace`, the benchmark dir
at `/benchmark`, the suite `_shared/` at `/_shared`, and `$METABENCH_OUT` under
`/out`. The contract itself is unchanged. `--no-docker` (or
`"docker": {"enabled": false}` in a manifest) runs on the host. The
reference-perf cache key uses the container image identity in docker mode instead
of the host fingerprint. Mining references additionally need MiningKit on the
host — set `METABENCH_MININGKIT_PATH` (no default is baked in); in docker mode it
is mounted read-only at `/miningkit`.

`benchmarks/examples/` (`sha256-node`, `sha256-ruby`, `sha256-python`) are
minimal templates for non-Swift benchmarks: each brings its own image and the
agent's `build.sh` just emits an executable `solve` (a shebang wrapper for
interpreted languages) — the same `build.sh → solve` contract the Swift/C++
benchmarks use.

## Build and run

```
npm install
npm run build
./bin/metabench run --harness echo --benchmark coingen/cn1
```

## Constraints

- Benchmarks must not import from `src/` — only shell-out contract.
- Adapters must populate `AdapterRunResult` fully; the runner does file-diffing itself.
- New benchmarks: drop a folder under `benchmarks/<suite>/<task>/` with manifest. No core changes.
- Swift solutions must be Linux-portable: tests/perf run on `swift:6.1-jammy`
  (aarch64) in a container. Guard platform-specific modules/APIs with
  `#if canImport(Glibc)` / `#if canImport(Darwin)` (e.g. `fesetround` via
  `<fenv.h>`, any `Darwin`/`simd` import). `platforms: [.macOS(.v13)]` in
  `Package.swift` does not prevent the Linux build.
- The workspace ignore-list (build artifacts skipped when provisioning/diffing a
  workspace and when fingerprinting a reference) is centralized in
  `src/runner/ignore.ts` (`DEFAULT_WORKSPACE_IGNORE`) and spans ecosystems
  (`.build`, `.swiftpm`, `node_modules`, `target`, `__pycache__`, `.venv`,
  `.bundle`, …). Add a basename there if your toolchain emits a new artifact dir.
