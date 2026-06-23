# metabench

A benchmark framework for AI agent harnesses and the models behind them. Each
run records three user-facing metrics:

- **Completion** — normalized 0-100% outcome from the benchmark judge.
- **Score** — optional deterministic scalar, only for benchmarks that define one.
- **Cost** — wall-clock seconds, tokens, and USD.

Benchmarks are pluggable folders under `benchmarks/`. Their scripts are invoked
through a shell contract, so the core runner has no language coupling.

## Install

```sh
npm install
npm run build
```

## Commands

```sh
./bin/metabench.js list
./bin/metabench.js validate
./bin/metabench.js validate coingen/cn1
./bin/metabench.js run --harness codex --benchmark diagnostics/hello --no-docker
./bin/metabench.js run --harness claude-code --benchmark coingen/cn1 \
  --model sonnet --repeat 3
./bin/metabench.js run --all --harness codex \
  --repeat 1 --report-dir results/report
./bin/metabench.js report results/
./bin/metabench.js harness --create codex-local --type codex --from-local ~/.codex
```

## Adapters

- `echo` — copies a known-good reference solution into the workspace; useful for
  testing the framework without paying for a real agent run.
- `claude-code` — invokes Claude Code and captures token/cost/transcript data.
- `codex` — invokes `codex exec` from an isolated `CODEX_HOME`.
- `opencode` — invokes `opencode run` from an isolated config/data home.

User-defined harness profiles live under `~/.metabench/harnesses/<name>/` (or
`$METABENCH_HOME/harnesses/<name>/`). Profiles can carry a copied harness home,
default model, skills, plugins, marketplaces, config, and instruction files.

## Pipeline

For every configured harness and benchmark:

1. Build the benchmark Docker image.
2. Create the harness container and install the harness/config into it.
3. Run the harness in Docker so it writes generated output in the workspace.
4. Create a fresh benchmark container and install the generated output into it.
5. Install/run the benchmark grading code in that container.
6. Write `completion`, optional deterministic `score`, and `cost`.

After a matrix run, `metabench report` emits chart data for cost vs completion
and cost vs score. Score charts contain only score-bearing benchmarks.

## Docker Execution

Docker is enabled by default. Omitting a manifest `docker` block still uses the
benchmark's `Dockerfile`; only `--no-docker` or `"docker": {"enabled": false}`
opts out. Use any base image required by the benchmark (`swift:6.1-jammy`,
`node:22-slim`, `ruby:3.3-slim`, `python:3.12-slim`, etc.).

The runner mounts:

- workspace at `/workspace`
- benchmark dir at `/benchmark`
- suite `_shared/` fixtures at `/_shared` where trusted stages need them
- writable output dir at `/out`

`$METABENCH_OUT` is the in-container path each script must write. Exit code 0
means the stage ran cleanly; benchmark failures belong in JSON, not in the exit
code.

## Stage Contracts

New benchmarks should use the isolated split:

| Stage | Image | Mounts | Network | Output |
|---|---|---|---|---|
| `respond` | agent | `/workspace` rw, `/benchmark` ro with reference masked, `/inputs` ro, `/out` rw | none | raw benchmark outputs |
| `judge` | agent | `/benchmark` ro, `/_shared` ro, `/out` rw, no workspace | none | test JSON |
| `oracle` | reference | reference workspace rw, `/benchmark` ro, `/inputs` ro, `/out` rw | none | truth JSON |
| legacy `test` | agent | `/workspace` rw, `/benchmark` ro, `/_shared` ro, `/out` rw | on | test JSON |

Test JSON:

```json
{
  "passed": 1,
  "failed": 0,
  "total": 1,
  "failures": [],
  "duration_seconds": 0.12,
  "completion": 100,
  "score": 77.5,
  "score_label": "geometry"
}
```

`completion` is optional in the script output; when absent, the runner derives it
from `passed / total * 100`. `score` and `score_label` are optional and should be
emitted only when the benchmark has a meaningful deterministic scalar.

If `respond` or legacy `test` exits non-zero or times out, the repeat is scored
as `agent_error` with completion zero. If `judge` or `oracle` fails, the repeat is
recorded as `infra_error`; other repeats continue, and infra repeats are excluded
from summary stat blocks.

## Agent Network Control

A benchmark can restrict what the agent may reach while it solves, via an
optional `network` block on the manifest or track:

```jsonc
"network": { "mode": "model-apis", "allow": ["internal.host"], "deny": ["claude.ai"] }
```

- `"open"` (default) — host subprocess with full network.
- `"model-apis"` — containerized harness with egress through an allowlisting
  proxy for model/auth APIs plus package registries.
- `"none"` — same container boundary with no egress.

`network.sandbox: true` containerizes the agent with only `/workspace` mounted,
independent of egress mode.

## Cost And Stats

Cost is computed independently when the model is known:
`run_cost.computed_cost_usd = tokens * price table`. Set
`METABENCH_PRICES_FILE` to override pricing.

Every `StatBlock` carries `mean`, `median`, `stddev`, `mad`, `cv`, `min`, `max`,
and `n`. Reports warn when rows for the same task mix benchmark content, Docker
isolation, or network policy.

## Result Layout

```text
results/<runId>/<suite>/<task>/
├── summary.json
├── 0/
│   ├── result.json
│   ├── test-result.json
│   ├── workspace-diff.json
│   └── transcript.ndjson
├── 1/
└── ...
```

`result.json` records execution provenance, harness/model identity, cost,
completion, optional score, the agent's completion claim, and artifacts.

## Adding A Benchmark

Drop a folder under `benchmarks/<suite>/<task>/` containing:

- `benchmark.json` — manifest declaring tracks, required agent outputs,
  `respond_command` + `judge_command` (or legacy `test_command`), budgets, Docker
  config, and optional `reference.oracle_command`.
- `prompt.md` — task prompt handed to the solver agent.
- `test-prompt.md` — optional harness-author guidance.
- `workspace/<track>/` or `workspace_repo` — starting workspace.
- `reference/<track>/` — trusted reference/oracle files when needed.
- `tests/respond.sh` — runs the agent output over expected-free inputs.
- `tests/judge.sh` — grades responses and writes test JSON.
- `Dockerfile` — per-benchmark image used for grading.

Recommended grading uses `reference.oracle_command`: the orchestrator generates
seeded, per-run-random inputs, the trusted reference writes `truth.json`, and the
judge compares the agent outputs against that truth. This prevents hardcoded
fixtures and memorized canonical vectors.

Run `./bin/metabench.js validate <suite>/<task>` to sanity-check.

## Layout

```text
metabench/
├── src/
│   ├── cli.ts
│   ├── adapters/
│   ├── benchmarks/
│   ├── runner/
│   ├── results/
│   └── util/
├── benchmarks/
├── results/
└── bin/metabench.js
```
