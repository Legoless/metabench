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

- `echo` — trusted smoke adapter for framework tests; it can synthesize simple
  diagnostic outputs from judge fixtures without paying for a real agent run.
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

For Dockerized grading, the runner mounts:

- workspace at `/workspace`
- benchmark dir at `/benchmark`
- writable output dir at `/out`

`$METABENCH_OUT` is the in-container path each script must write. Exit code 0
means the stage ran cleanly; benchmark failures belong in JSON, not in the exit
code.

## Stage Contracts

New benchmarks should use a single judge script:

```json
"runCommand": "judge/run.sh {{workspace}}"
```

`judge/run.sh` receives the generated workspace path as its first argument, reads
any fixture files from `judge/`, runs the harness output, and writes test JSON to
`$METABENCH_OUT`.

| Stage | Image | Mounts | Network | Output |
|---|---|---|---|---|
| `test` (`judge/run.sh`) | agent output | `/workspace` rw, `/benchmark` ro, `/out` rw | benchmark policy | test JSON |
| legacy `respond` | agent | `/workspace` rw, `/benchmark` ro with reference masked, `/inputs` ro, `/out` rw | none | raw benchmark outputs |
| legacy `judge` | agent | `/benchmark` ro, `/out` rw, no workspace | none | test JSON |
| legacy `oracle` | reference | reference workspace rw, `/benchmark` ro, `/inputs` ro, `/out` rw | none | truth JSON |

Test JSON:

```json
{
  "passed": 1,
  "failed": 0,
  "total": 1,
  "failures": [],
  "duration_seconds": 0.12,
  "completion": 100.0,
  "score": 78,
  "score_label": "geometry"
}
```

`completion` is optional in the script output; when absent, the runner derives it
from `passed / total * 100`. Current benchmarks emit `completion` as a float and
`score` as an integer. `score` and `score_label` are optional and should be
emitted only when the benchmark has a meaningful deterministic scalar.

If `respond` or legacy `test` exits non-zero or times out, the repeat is scored
as `agent_error` with completion zero. If `judge` or `oracle` fails, the repeat is
recorded as `infra_error`; other repeats continue, and infra repeats are excluded
from summary stat blocks.

## Agent Network Control

A benchmark can restrict what the agent may reach while it solves, via an
optional `network` block on the manifest or instruction:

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

- `benchmark.json` — manifest declaring instructions, expected outputs, and
  `runCommand: "judge/run.sh {{workspace}}"`. Docker is enabled by default from
  metabench; add a `docker` block only for non-default behavior.
- `prompt.md` or `prompt_source` — task prompt handed to the solver agent.
  `prompt_source` currently supports GitHub issues:
  `{ "type": "github_issue", "url": "https://github.com/owner/repo/issues/123",
  "snapshot_file": "issue-snapshot.json" }`. When `snapshot_file` is present,
  validation and runs use the committed snapshot without network; otherwise
  metabench fetches the issue from the GitHub API and records the rendered prompt
  digest in each result.
- `workspace/<instruction>/` or `workspace_repo` — starting workspace. `workspace_repo`
  clones a git URL or local repo, optionally checks out `ref`, and strips `.git`
  history by default before copying it into each repeat's workspace.
- `judge/run.sh` — grades the generated workspace and writes test JSON.
- `judge/` fixtures — any files needed by `judge/run.sh`.
- `Dockerfile` — per-benchmark image used for grading.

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
