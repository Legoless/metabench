# metabench

A benchmark framework for AI agent harnesses and the models behind them. Each
run records three user-facing metrics:

- **Completion** — normalized 0-100% outcome from the benchmark judge.
- **Score** — optional deterministic scalar, only for benchmarks that define one.
- **Cost** — wall-clock seconds, tokens, and USD.

Benchmarks are pluggable folders under `./.metabench/benchmarks/`,
`~/.metabench/benchmarks/`, or the built-in `benchmarks/` tree. Their scripts are
invoked through a shell contract, so the core runner has no language coupling.

## Install

```sh
npm install
npm run build
```

## Commands

```sh
metabench benchmark list
metabench benchmark validate
metabench benchmark validate coingen/cn1
metabench run --harness codex --benchmark examples/sha256-node
metabench run --harness claude-code --benchmark coingen/cn1 \
  --model sonnet --repeat 3
metabench run --all --harness codex \
  --repeat 1 --report-dir results/report
metabench report results/
metabench harness --create codex-local --type codex --from-local ~/.codex
metabench harness validate
```

Pass `--json` before the command to disable human formatting and print
command-specific parseable JSON to stdout. Success payloads keep the same shape
as the underlying command artifact, while CLI help, version, and error paths use
small `{ ok, ... }` envelopes.

## Adapters

- `echo` — trusted smoke adapter for framework tests; it can synthesize simple
  diagnostic outputs from judge fixtures without paying for a real agent run.
- `claude-code` — invokes Claude Code and captures token/cost/transcript data.
- `codex` — invokes `codex exec` from an isolated `CODEX_HOME`.
- `opencode` — invokes `opencode run` from an isolated config/data home.

Built-in harness profiles live under `./harnesses/<name>/` and load by default.
User-defined profiles live under `./.metabench/harnesses/<name>/` for
project-local config, and `~/.metabench/harnesses/<name>/` for global config.
Project-local profiles are resolved before home profiles, then built-ins fill in
the defaults. `$METABENCH_HOME` overrides the two `.metabench` paths but still
keeps the built-in root harnesses available. The global CLI flag
`--root-dir <path>` is an alias for `$METABENCH_HOME`, so
`metabench --root-dir /path/to/configs harness list` reads additional harnesses
from `/path/to/configs/harnesses/` without requiring a `.metabench` suffix.
Profiles can carry a copied harness home, default model, skills, plugins,
marketplaces, config, and instruction files.

## Pipeline

For every configured harness and benchmark:

1. Build the benchmark Docker image.
2. Create the harness container and install the harness/config into it.
3. Run the harness in Docker so it writes generated output in the workspace.
4. Run `respond_command` in an isolated benchmark container with only the
   workspace and input-only fixtures.
5. Run `judge_command` in a trusted benchmark container with fixtures and no
   workspace.
6. Write `completion`, optional deterministic `score`, and `cost`.

After a matrix run, `metabench report` emits chart data for cost vs completion
and cost vs score. Score charts contain only score-bearing benchmarks.

## Docker Execution

Docker is required. Omitting a manifest `docker` block still uses the benchmark's
`Dockerfile`; there is no supported host-execution mode. Use any base image
required by the benchmark (`swift:6.1-jammy`, `node:22-slim`, `ruby:3.3-slim`,
`python:3.12-slim`, etc.).

For Dockerized grading, the runner mounts:

- workspace at `/workspace`
- benchmark dir at `/benchmark`
- writable output dir at `/out`

`$METABENCH_OUT` is the in-container path each script must write. Exit code 0
means the stage ran cleanly; benchmark failures belong in JSON, not in the exit
code.

## Stage Contracts

Benchmarks must split agent-code execution from trusted judging:

```json
"respond_command": "python3 judge/respond.py",
"judge_command": "python3 judge/judge.py judge/fixtures.json \"$METABENCH_RESPONSES\""
```

`respond_command` runs the generated code and writes raw outputs to
`$METABENCH_OUT`. `judge_command` reads those raw outputs through
`$METABENCH_RESPONSES`, compares against trusted fixtures, and writes test JSON to
`$METABENCH_OUT`.

For trusted answer files outside `judge/fixtures.json`, declare `answer_masks`
with benchmark-relative paths. Absolute paths and `..` segments are rejected, and
answer-like judge files without an explicit mask fail validation. The respond
stage overlays those paths with empty files or directories so agent code cannot
read the answer key.

| Stage | Toolchain image | Mounts | Network | Output |
|---|---|---|---|---|
| `respond` | agent | `/workspace` rw, `/benchmark` ro with answers masked, `/inputs` ro, `/out` rw | none | raw benchmark outputs |
| `judge` | trusted judge | `/benchmark` ro, `/out` rw, no workspace | none | test JSON |
| `oracle` | reference | reference workspace rw, `/benchmark` ro, `/inputs` ro, `/out` rw | none | truth JSON |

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

If `respond` exits non-zero or times out, the repeat is scored as `agent_error`
with completion zero. If `judge` or `oracle` fails, the repeat is recorded as
`infra_error`; other repeats continue, and infra repeats are excluded from
summary stat blocks.

## Agent Network Control

A benchmark can restrict what the agent may reach while it solves, via an
optional `network` block on the manifest or instruction:

```jsonc
"network": { "mode": "model-apis", "allow": ["internal.host"], "deny": ["claude.ai"] }
```

- `"open"` (default) — containerized harness with unrestricted egress.
- `"model-apis"` — containerized harness with egress through an allowlisting
  proxy for model/auth APIs plus package registries.
- `"none"` — same container boundary with no egress.

Real harnesses are always containerized with only `/workspace` mounted. The
`network.sandbox` flag is retained for provenance and trusted/manual paths.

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

Drop a project-local folder under `./.metabench/benchmarks/<suite>/<task>/`.
The built-in repo tree still uses `benchmarks/<suite>/<task>/`, and home-level
reusable benchmarks can live under `~/.metabench/benchmarks/<suite>/<task>/`.
Each benchmark folder contains:

- `benchmark.json` — manifest declaring instructions, expected outputs,
  `respond_command`, and `judge_command`. Docker is required; add a `docker`
  block only for non-default image, target, mount, or run-arg behavior.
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
- `judge/respond.*` — runs generated code against inputs and writes raw outputs.
- `judge/judge.*` — grades raw outputs and writes test JSON.
- `judge/` fixtures — any files needed by the trusted judge.
- `Dockerfile` — per-benchmark image used for grading.

Run `metabench benchmark validate <suite>/<task>` to sanity-check.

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
├── harnesses/
├── results/
└── bin/metabench.js
```
