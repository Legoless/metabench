# metabench

A benchmark framework for AI agent harnesses (Claude Code today; pluggable adapter interface for future harnesses) and the models behind them. Captures three independent axes per run:

- **Correctness** — % of parity fixtures passing
- **Performance** — throughput ratio and wall-clock ratio vs a reference implementation
- **Cost** — wall-clock seconds, tokens (in / out / cache-read / cache-create), USD

Benchmarks are pluggable folders under `benchmarks/`. Tests and perf scripts live alongside each benchmark and are invoked via shell contract — the core has no language coupling.

## Install

```
npm install
npm run build
```

## Commands

```
./bin/metabench.js list                           # List benchmarks and adapters
./bin/metabench.js validate                       # Sanity-check all benchmark manifests
./bin/metabench.js validate coingen/cn1           # Validate one
./bin/metabench.js run --harness echo --benchmark diagnostics/hello
./bin/metabench.js run --harness claude-code --benchmark coingen/cn1 \
    --model sonnet --repeat 3                     # Real Claude Code run
./bin/metabench.js report results/                # Aggregate + markdown table
./bin/metabench.js refresh-fixtures --coingen ../CoinGen
```

## Adapters

- `echo` — copies a known-good reference solution into the workspace; useful for testing the framework without paying for a real agent run.
- `claude-code` — invokes `claude -p --output-format stream-json --verbose --dangerously-skip-permissions` and captures token/cost/transcript from the NDJSON stream.

New harnesses can be added by implementing the `HarnessAdapter` interface in `src/adapters/types.ts` and registering them in `src/adapters/registry.ts`.

## Result layout

Every `metabench run` writes:

```
results/<runId>/<suite>/<task>/
├── summary.json                  # mean+stddev across repeats
├── perf-reference.json           # cached / measured reference perf
├── 0/
│   ├── result.json               # per-repeat result
│   ├── test-result.json
│   ├── perf-result.json
│   ├── workspace-diff.json       # files agent added/modified/removed
│   └── transcript.ndjson         # raw harness transcript (if any)
├── 1/
└── …
```

## Reference perf cache

The first `metabench run` against a benchmark measures reference perf and stores the result at `~/.metabench/refcache.json` keyed by `(suite, task, track, reference-workspace SHA, host fingerprint)` with the manifest's TTL. Subsequent runs skip the (expensive) reference build + measurement. Pass `--rebench-reference` to force a fresh measurement.

## Adding a benchmark

Drop a folder under `benchmarks/<suite>/<task>/` containing:

- `benchmark.json` — manifest declaring `tracks`, `agent_must_produce`, `test_command`, `perf_command`, `reference.perf_command`, budgets. Optional `test_prompt_file` points at the harness-author spec.
- `prompt.md` — task prompt handed verbatim to the solver agent.
- `test-prompt.md` — (optional, referenced via `test_prompt_file`) spec for the engineer/agent writing the Swift harness: fixture format, harness/perf binary contract, output JSON schema.
- `workspace/<track>/` — scaffold copied into the agent's tempdir per run. For Swift, a Swift package with `Sources/Solution/` (agent's target) plus frozen `MetabenchHarness` / `MetabenchPerf` executables.
- `reference/<track>/` — reference implementation used to compute the perf baseline. A tiny Swift package whose `Solution` module wraps `MiningKit`. For a fair ratio it must mirror the agent's cost model — e.g. mining/randomx builds MiningKit's RandomX VM once in `Cache.init` and calls only the tight per-hash path, never the per-call `AlgorithmCoordinator` dispatch.
- `tests/run-tests.sh` and `perf/run-perf.sh` — write JSON to `$METABENCH_OUT`.

Run `./bin/metabench.js validate <suite>/<task>` to sanity-check.

## Single-binary

```
npm run binary       # produces ./metabench-bin via bun build --compile
./metabench-bin list
```

## Layout

```
metabench/
├── src/
│   ├── cli.ts                                CLI entrypoint
│   ├── adapters/{echo,claude-code}.ts
│   ├── benchmarks/{manifest,discovery,validate,refresh-fixtures}.ts
│   ├── runner/{orchestrator,workspace,budgets,reference-cache}.ts
│   ├── results/{schema,writer,aggregate,report}.ts
│   └── util/{env,exec}.ts
├── benchmarks/
│   ├── coingen/{suite.json, _shared/parity-fixtures.json, cn1/, cn0/}
│   ├── mining/{suite.json, randomx/}
│   └── diagnostics/hello/
├── results/                                  gitignored
└── bin/metabench.js                          thin loader for dist/cli.js
```
