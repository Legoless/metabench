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
./bin/metabench.js run --all --harness echo \
    --repeat 1 --report-dir results/report        # Matrix run + chart data
./bin/metabench.js harness --create codex-local --type codex --from-local ~/.codex
./bin/metabench.js run --harness codex-local --benchmark coingen/cn1
./bin/metabench.js report results/                # Aggregate + markdown table
./bin/metabench.js refresh-fixtures --coingen ../CoinGen
```

## Adapters

- `echo` — copies a known-good reference solution into the workspace; useful for testing the framework without paying for a real agent run.
- `claude-code` — invokes `claude -p --output-format stream-json --verbose --dangerously-skip-permissions` and captures token/cost/transcript from the NDJSON stream.
- `codex` — invokes `codex exec` from an isolated `CODEX_HOME`.
- `opencode` — invokes `opencode run` from an isolated config/data home.

User-defined harness profiles live under `~/.metabench/harnesses/<name>/` (or
`$METABENCH_HOME/harnesses/<name>/`). Each profile has a `harness.json` manifest
and can carry resource files such as a `.claude/` config pack, a copied harness
home under `home/`, default model, skills, plugins, marketplaces, config, and
instruction files. `harness.json` can point at a resource pack with
`resources.homeDir` plus `resources.instructions`, or use the older top-level
`homeDir` and `instructions` fields. Profiles are used exactly like built-ins:

```
./bin/metabench.js harness --create codex-local --type codex --from-local ~/.codex \
  --model gpt-5.5 --skill ~/skills/probe --config '{"model_reasoning_effort":"high"}'
./bin/metabench.js harness --create --from-local  # auto-detect ~/.claude, ~/.codex, opencode
./bin/metabench.js harness --list
./bin/metabench.js harness --show codex-local
./bin/metabench.js run --harness codex-local --benchmark coingen/cn1
```

`--from-local` copies the portable parts of the local `.claude`, `.codex`, or
opencode config folder into the profile so containerized harness runs can mount
that stored profile instead of the host config path. For Codex this keeps config,
auth, agents, prompts, skills, and plugins, while skipping runtime bulk such as
sessions, worktrees, logs, sqlite state, generated images, and temp/cache folders.
Built-in adapters still exist for code-level extensions; add a new adapter by
implementing `HarnessAdapter` in `src/adapters/types.ts` and registering it in
`src/adapters/registry.ts`.

## Agent network control

A benchmark can restrict what the **agent** may reach while it solves, via an
optional `network` block (on the manifest or per-track, `track.network ??
manifest.network`):

- `"open"` (default) — the agent runs as a host subprocess with full network
  (unchanged behavior).
- `"model-apis"` — **airtight**: the agent CLI runs inside a container attached to
  an `--internal` Docker network whose only egress is an allowlisting proxy, so it
  can reach only model/auth APIs **plus** package registries (and any extra
  `allow` hosts) — raw sockets / unset-env can't escape. Requires docker.
- `"none"` — same airtight container, no egress at all (offline / local models).

```jsonc
"network": { "mode": "model-apis", "allow": ["internal.host"], "deny": ["claude.ai"] }
```

Results record the *enforced* reality under `execution.network`
(`enforcement`/`enforced`/`allow`/`proxy_denied`), and every proxy ALLOW/DENY
decision is logged to `proxy.log` in the run dir. `network.sandbox: true`
containerizes the agent (only `/workspace` mounted — it can't read the reference
or fixtures) **independent** of egress, for filesystem isolation. See AGENTS.md for
the full mechanism, the permissive-registry rationale, and the residual DNS-exfil note.

## Benchmark consistency

Cost and performance are made comparable across harnesses and runs:

- **Perf** is multi-sampled (median of `METABENCH_PERF_SAMPLES`, default 3),
  CPU-pinnable (`METABENCH_PERF_CPUSET` → `--cpuset-cpus`), and flags high
  run-to-run variance as `performance.agent.unreliable` (throttling/contention).
- **Cost** is computed independently as `run_cost.computed_cost_usd` = tokens × a
  versioned price table (overridable via `METABENCH_PRICES_FILE`), so it's
  comparable even when a harness reports `$0` (codex). The report prefers it.
- **Pinning**: harness CLI version + base image are build-args; the resolved
  version is in `harness.version`. Pin the model with `--model` so it's recorded.
- **Stats**: every `StatBlock` carries `median`/`mad`/`cv`; `metabench report`
  emits a per-task **⚠ Comparability** warning when rows aren't apples-to-apples
  (different content_sha, CPU, isolation, or network policy) or have noisy perf.

See AGENTS.md for the full knobs.

## Docker execution

By default, each benchmark's correctness test and perf (both the agent's and
the reference's) run inside a per-benchmark Linux container built from
`benchmarks/<suite>/<task>/Dockerfile`; omitting the `docker` block still uses
that default Dockerfile. Use **any** base image: `swift:6.1-jammy`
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

### Stage contracts

Each stage is one manifest shell command run in a container with only the mounts
that stage needs (`/benchmark` is always mounted read-only). `$METABENCH_OUT` is
the in-container path of the stage's output file (under the writable `/out`
mount); `$METABENCH_WORKSPACE` is set whenever `/workspace` is mounted.

| Stage | Image | Mounts | Network | Env (beyond `METABENCH_OUT`) | `$METABENCH_OUT` shape |
|---|---|---|---|---|---|
| respond | agent | `/workspace` rw, `/benchmark` ro (reference **masked**), `/inputs` ro, `/out` rw — no `/_shared` | none | `METABENCH_WORKSPACE`, `METABENCH_INPUTS` | raw outputs (benchmark-defined `outputs.json`) |
| judge | agent | `/benchmark` ro, `/_shared` ro, `/out` rw — **no workspace** | none | `METABENCH_RESPONSES`, `METABENCH_TRUTH` (oracle tracks only) | test JSON |
| oracle | reference | `/workspace` (reference dir) rw, `/benchmark` ro, `/inputs` ro, `/out` rw — no `/_shared` | none | `METABENCH_WORKSPACE`, `METABENCH_INPUTS`, `METABENCH_MININGKIT_PATH`¹ | truth (same shape as respond outputs) |
| agent perf | agent | `/workspace` rw, `/benchmark` ro (reference **masked**), `/out` rw — no `/_shared`, no `/inputs` | none | `METABENCH_WORKSPACE` | perf JSON |
| reference perf | reference | `/workspace` (reference dir) rw, `/benchmark` ro, `/_shared` ro, `/out` rw | none | `METABENCH_WORKSPACE`, `METABENCH_MININGKIT_PATH`¹ | perf JSON |
| legacy test | agent | `/workspace` rw, `/benchmark` ro (reference **visible**), `/_shared` ro, `/out` rw | on | `METABENCH_WORKSPACE`, `METABENCH_COMPLETION` | test JSON |

Test JSON: `{passed, failed, total, failures: [{name, expected?, actual?, message?}], duration_seconds, completion?, score?, score_label?}`.
Perf JSON: `{hashes_per_second, wall_clock_seconds, threads, duration_seconds, samples?}`.

¹ Forwarded (and mounted read-only at `/miningkit`) only when set on the host.
`METABENCH_PERF_*` and `METABENCH_RX_JIT` are forwarded from the host env into
every containerized stage; `METABENCH_COMPLETION` / `METABENCH_RESPONSES` /
`METABENCH_TRUTH` values are rewritten to their in-container `/out/<basename>`
paths. "Masked" means an empty directory is overlaid on `/benchmark/reference`.
On a legacy (`test_command`) track, agent perf also runs with the permissive
legacy profile (workspace + `/_shared`, network on) instead of the sandboxed row.

**Exit codes are enforced.** Exit 0 means "ran cleanly" — even when fixtures
fail; failures belong in the JSON, never in the exit code. A non-zero exit, a
`null` exit code (killed by a signal), or a timeout in a stage that runs the
**agent's** code is an **agent failure** with `exit_reason` promoted to
`agent_error`: in respond or legacy test, correctness is scored zero with a
`skipped_reason`; in agent perf, perf is scored 0 H/s (details in
`<repeat>/perf-error.txt`) while correctness keeps its real score. The same in
judge or oracle is an **infra error** — the repeat is recorded with
`exit_reason: "infra_error"` (see Result layout). Reference perf is measured
once **before** the repeats, so a failure there aborts the whole run (no
`summary.json`). A timed-out container is reaped with `docker rm -f`.

**Timeouts.** Per-stage defaults: respond / oracle / legacy test 30 min,
reference perf 20 min, agent perf 15 min, judge 10 min. A track can override
any subset (in seconds) via the optional `timeouts_seconds` manifest field,
e.g. `"timeouts_seconds": { "respond": 3600, "judge": 300 }` — absent keys keep
the defaults.

### Reference baselines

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

Each `result.json` carries provenance: an `execution` block (`docker_enabled`;
`isolated` — true when the track defines the respond/judge split **and** docker
was on;
`benchmark_fingerprint_ok` — a tamper check that fingerprints the benchmark dir
+ suite `_shared/` before and after the agent run, with grading skipped on
mismatch; plus agent and reference image refs + ids), `benchmark.content_sha`
(a fingerprint of the whole benchmark dir + `_shared/` — unlike `manifest_sha`
it changes when scripts, the Dockerfile, the workspace template, the reference,
or the fixtures change), and `metabench.commit` (best-effort git commit of the
benchmark repo). `run_cost.wall_clock_seconds` is measured by the orchestrator
around the adapter run — the harness's own figure is kept as
`adapter_reported_wall_clock_seconds`, and token/cost figures are tagged
`usage_source: "harness_reported"` (no independent measurement yet).

A repeat that hits an infra error no longer aborts the run: it is recorded as a
degenerate result (`exit_reason: "infra_error"`, a top-level `error` field, and
`<repeat>/error.json`), the remaining repeats still run, and `summary.json` is
still written — the CLI exits non-zero only when **every** repeat infra-failed.
Infra-failed repeats are **excluded from the summary stat blocks** (they are
orchestrator faults, not agent performance) but still counted in `repeats` and
the `exit_reasons` histogram; `scored_repeats` says how many repeats the stats
cover. A failing repeat's workspace is preserved at `<repeat>/workspace` for
debugging.

## Reference perf cache

The first `metabench run` against a benchmark measures reference perf and stores the result at `~/.metabench/refcache.json` keyed by `(suite, task, track, reference-workspace SHA, environment fingerprint)` with the manifest's TTL. Subsequent runs skip the (expensive) reference build + measurement. Pass `--rebench-reference` to force a fresh measurement. In docker mode the environment fingerprint is the container image identity (image tag + the `docker image inspect` image Id), because perf depends on the image, not the host CPU/OS; in `--no-docker` mode it remains the host fingerprint. A rebuilt image (or a new base-image pull) invalidates cached reference perf.

## Adding a benchmark

Drop a folder under `benchmarks/<suite>/<task>/` containing:

- `benchmark.json` — manifest declaring `tracks`, `agent_must_produce`, `respond_command`, `judge_command`, `perf_command`, `reference.perf_command`, budgets. Optional: `reference.oracle_command` (recommended — see below), per-track `timeouts_seconds` overrides, and `test_prompt_file` pointing at the harness-author spec.
- `prompt.md` — task prompt handed verbatim to the solver agent.
- `test-prompt.md` — (optional, referenced via `test_prompt_file`) spec for the engineer/agent writing the Swift harness: fixture format, harness/perf binary contract, output JSON schema.
- `workspace/<track>/` — scaffold copied into the agent's tempdir per run. For Swift, a Swift package with `Sources/Solution/` (agent's target) plus frozen `MetabenchHarness` / `MetabenchPerf` executables.
- `reference/<track>/` — reference implementation used to compute the perf baseline. A tiny Swift package whose `Solution` module wraps `MiningKit`. For a fair ratio it must mirror the agent's cost model — e.g. mining/randomx builds MiningKit's RandomX VM once in `Cache.init` and calls only the tight per-hash path, never the per-call `AlgorithmCoordinator` dispatch.
- `tests/respond.sh` — runs the agent's code in the sandbox (no `/_shared`,
  reference masked, `--network=none`) over the inputs at `$METABENCH_INPUTS`
  and writes raw outputs to `$METABENCH_OUT`.
- `tests/judge.sh` — the trusted compare (no workspace mounted): reads the
  respond outputs from `$METABENCH_RESPONSES`, grades against the `/_shared`
  fixtures — or against `$METABENCH_TRUTH` on oracle tracks — and writes the
  test JSON to `$METABENCH_OUT`.
- `perf/run-perf.sh` and `perf/run-reference-perf.sh` — write perf JSON to
  `$METABENCH_OUT` (see the stage-contract table above).
- `Dockerfile` — per-benchmark image used to run test + perf in a Linux
  container (default). Use **any** base image: `FROM swift:6.1-jammy` + git for
  Swift, or `node:22-slim` / `ruby:3.3-slim` / `python:3.12-slim`, etc. The
  workspace, `_shared/` fixtures, and (for mining) MiningKit are bind-mounted at
  run time (not copied). Add an optional `"docker"` block to `benchmark.json`
  (`enabled`, `dockerfile`, `image?`, `build_args`, `run_args`, `mounts`) — on
  the manifest or per-track. Omit the block to use `Dockerfile` with Docker
  enabled; set `enabled: false` to keep the benchmark host-only. Swift solutions
  must build on Linux — guard Apple-only
  imports with `#if canImport(...)`.

**Recommended: grade against the reference (`reference.oracle_command`).**
Setting it switches correctness from committed `expected_*` fixtures to a
reference-as-oracle path: the orchestrator generates SEEDED, per-run-random
inputs (the curated edge vectors preserved, plus `METABENCH_FUZZ_VECTORS` fuzz
vectors per group — default 16), the trusted reference computes `truth.json`
over those same inputs in the reference image (where the agent's code never
runs), and the judge compares the respond outputs to that truth by position.
This defeats hardcoded constants, precomputed lookup tables, and memorized
canonical vectors — the agent cannot predict the inputs. The seed and
`inputs_sha256` are recorded per repeat in `inputs-seed.json` (written only
after respond finishes). A track with `oracle_command` must also define
`respond_command` + `judge_command`. See `mining/randomx`,
`mining/randomx-open`, and `coingen/{cn0,cn1}`.

**Legacy escape hatch:** a single `test_command` is still accepted in place of
the respond/judge pair, but it runs the agent's code in the same container as
`/_shared` and the unmasked reference — i.e. alongside the answers. Only use it
where no answer is present in the benchmark (`diagnostics/hello` does).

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
│   ├── runner/{orchestrator,stage,docker,workspace,budgets,reference-cache,ignore}.ts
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
