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
