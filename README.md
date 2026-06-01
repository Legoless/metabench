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

## Docker execution

By default, each benchmark's correctness test and perf (both the agent's and
the reference's) run inside a per-benchmark Linux container built from
`benchmarks/<suite>/<task>/Dockerfile`. Use **any** base image: `swift:6.1-jammy`
+ git for Swift (swift-crypto fetched at build time), or `node:22-slim` /
`ruby:3.3-slim` / `python:3.12-slim` (see `benchmarks/examples/`). The `docker`
block may live on the manifest or per-track (`track.docker ?? manifest.docker`),
so different tracks of one benchmark can use different toolchains. At run time
the orchestrator bind-mounts the workspace (or reference dir) at `/workspace`,
the benchmark dir at `/benchmark`, the suite's `_shared/` fixtures at
`/_shared`, and a writable `$METABENCH_OUT` directory at `/out`; it then reads
the result JSON from the host side of the `/out` mount after the container
exits. The shell contract is unchanged (write JSON to `$METABENCH_OUT`, exit 0
= ran cleanly) — only the execution location moves into the container.

**Isolation (anti-cheat).** Running the agent's code in the same container as the
reference or the fixtures is gameable — a `solve` could read
`/_shared/parity-fixtures.json` or `exec` a baked reference. Docker benchmarks
therefore split correctness into a sandboxed **respond** step (`respond_command`:
workspace + an inputs-only fixtures view, **no** `/_shared`,
`/benchmark/reference` masked empty, `--network=none`) that emits raw outputs, and
a trusted **judge** step (`judge_command`: fixtures + outputs, **no** workspace)
that compares byte-for-byte. Agent perf runs in the same sandbox; the reference
perf runs in a separate image — for a Dockerfile that bakes a reference, make it
multi-stage and set `docker.target` (agent, no reference) + `docker.reference_target`
(reference). **Every** benchmark uses this model — `examples/*`,
`mining/randomx-open`, `mining/randomx`, and `coingen/{cn0,cn1}` — so nothing runs
on the host. `--no-docker` exists for local debugging but does not sandbox.

The **reference** baseline must be Linux-buildable in docker mode. MiningKit
(the Swift reference) is Apple-only and does not build in a Linux container, so
each benchmark supplies a Linux reference baked into its image:
`mining/randomx` builds the canonical `tevador/RandomX` C++ library and a tiny
`rxperf` driver (`/opt/rxref/rxperf`, light mode, single-thread) — see
`reference/cpp/rxperf.cpp` and `perf/run-reference-perf.sh`, which runs the C++
driver in-container and falls back to the MiningKit Swift reference on the host
(`--no-docker`). MiningKit is therefore used **only** on the host path; its
location comes from `METABENCH_MININGKIT_PATH` (required for the mining host /
reference path — no default is baked into the core) and is never written into
committed manifests. `coingen/cn0` + `coingen/cn1` now run in docker too: their
reference image builds the canonical Monero CryptoNight (cn/0 + cn/1) portable
(soft-AES) into `/opt/cnref/cnperf` as the Linux perf baseline, verified against
the committed XMRig vectors at build time (the agent's image omits it).

Because the reference baseline differs between host (MiningKit Swift) and docker
(tevador C++), perf ratios are only comparable **within a single run**.

Pass `--no-docker` to `metabench run` to run test/perf on the host exactly as
before. A benchmark can also opt out permanently with
`"docker": { "enabled": false }` in its `benchmark.json` (diagnostics/hello
does this — it is the host-path smoke test).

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

The first `metabench run` against a benchmark measures reference perf and stores the result at `~/.metabench/refcache.json` keyed by `(suite, task, track, reference-workspace SHA, environment fingerprint)` with the manifest's TTL. Subsequent runs skip the (expensive) reference build + measurement. Pass `--rebench-reference` to force a fresh measurement. In docker mode the environment fingerprint is the container image identity (image tag + the `docker image inspect` image Id), because perf depends on the image, not the host CPU/OS; in `--no-docker` mode it remains the host fingerprint. A rebuilt image (or a new base-image pull) invalidates cached reference perf.

## Adding a benchmark

Drop a folder under `benchmarks/<suite>/<task>/` containing:

- `benchmark.json` — manifest declaring `tracks`, `agent_must_produce`, `test_command`, `perf_command`, `reference.perf_command`, budgets. Optional `test_prompt_file` points at the harness-author spec.
- `prompt.md` — task prompt handed verbatim to the solver agent.
- `test-prompt.md` — (optional, referenced via `test_prompt_file`) spec for the engineer/agent writing the Swift harness: fixture format, harness/perf binary contract, output JSON schema.
- `workspace/<track>/` — scaffold copied into the agent's tempdir per run. For Swift, a Swift package with `Sources/Solution/` (agent's target) plus frozen `MetabenchHarness` / `MetabenchPerf` executables.
- `reference/<track>/` — reference implementation used to compute the perf baseline. A tiny Swift package whose `Solution` module wraps `MiningKit`. For a fair ratio it must mirror the agent's cost model — e.g. mining/randomx builds MiningKit's RandomX VM once in `Cache.init` and calls only the tight per-hash path, never the per-call `AlgorithmCoordinator` dispatch.
- `tests/run-tests.sh` and `perf/run-perf.sh` — write JSON to `$METABENCH_OUT`.
- `Dockerfile` — per-benchmark image used to run test + perf in a Linux
  container (default). Use **any** base image: `FROM swift:6.1-jammy` + git for
  Swift, or `node:22-slim` / `ruby:3.3-slim` / `python:3.12-slim`, etc. The
  workspace, `_shared/` fixtures, and (for mining) MiningKit are bind-mounted at
  run time (not copied). Add an optional `"docker"` block to `benchmark.json`
  (`enabled`, `dockerfile`, `image?`, `build_args`, `run_args`, `mounts`) — on
  the manifest or per-track. Omit the block or set `enabled: false` to keep the
  benchmark host-only. Swift solutions must build on Linux — guard Apple-only
  imports with `#if canImport(...)`.

For a **non-Swift / interpreted** benchmark, see `benchmarks/examples/`
(`sha256-node`, `sha256-ruby`, `sha256-python`): the agent's `build.sh` simply
emits an executable `solve` (a shebang wrapper), and the same `build.sh → solve`
shell contract applies. These are the canonical copy-paste templates.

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
│   ├── runner/{orchestrator,workspace,budgets,reference-cache,ignore}.ts
│   ├── results/{schema,writer,aggregate,report}.ts
│   └── util/{env,exec}.ts
├── benchmarks/
│   ├── coingen/{suite.json, _shared/parity-fixtures.json, cn1/, cn0/}
│   ├── mining/{suite.json, randomx/, randomx-open/}
│   ├── examples/{suite.json, _shared/, sha256-{node,ruby,python}/}
│   └── diagnostics/hello/
├── results/                                  gitignored
└── bin/metabench.js                          thin loader for dist/cli.js
```
