# Metabench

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
  --model sonnet
metabench run --all --harness codex \
  --results-dir results
metabench report merge results/ --out results/report
metabench report view results/report
metabench harness create codex-local --type codex --from-local ~/.codex
metabench harness validate
metabench harness install-skill
metabench benchmark validate coingen/cn1 --deep --audit-out audit.json
metabench benchmark install-skill
```

Pass `--json` before the command to disable human formatting and print
command-specific parseable JSON to stdout. Success payloads keep the same shape
as the underlying command artifact, while CLI help, version, and error paths use
small `{ ok, ... }` envelopes.

## Adapters

- `claude-code` — invokes Claude Code and captures token/cost/transcript data.
- `codex` — invokes `codex exec` from an isolated `CODEX_HOME`.
- `opencode` — invokes `opencode run` from an isolated config/data home.
- `custom` — a hand-authored bundle (`harness.json` with `type: "custom"` + its
  own `Dockerfile`) so an arbitrary agent CLI can be benchmarked. Author one with
  `metabench harness install-skill` (installs the `create-custom-harness` skill).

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

1. Build the benchmark Docker image (the answer-free agent-stage image).
2. Compose the agent image: layer the harness CLI onto that benchmark image.
3. Copy the Room A workspace into a per-repeat agent runtime image, run the
   harness there, then copy `/workspace` back out after the container exits.
4. Copy the agent's declared `output.files` (or the whole workspace when
   `output.includeWorkspace` is set) into a fresh copy of the benchmark
   scaffolding — the isolated judge workspace.
5. In a fresh benchmark container (no CLI), run the single `judge.command`,
   which builds/runs the agent's output AND grades it, reading fixtures from
   `$METABENCH_INPUTS` and writing test JSON to `$METABENCH_OUT`.
6. Write `completion`, optional deterministic `score`, and `cost`.

After a matrix run, `metabench report merge` emits chart data for cost vs
completion and cost vs score. Score charts contain only score-bearing benchmarks.
Use `metabench report view <dir>` to serve an interactive viewer for a directory
containing results or `report.json` files.

## Docker Execution

Docker is required. Omitting a manifest `docker` block still uses the benchmark's
`Dockerfile`; there is no supported host-execution mode. Use any base image
required by the benchmark (`swift:6.1-jammy`, `node:22-slim`, `ruby:3.3-slim`,
`python:3.12-slim`, etc.).

For Dockerized execution, the runner provides:

- active workspace copied into the runtime image at `/workspace`
- benchmark dir mounted at `/benchmark`
- writable output dir mounted at `/out`

`$METABENCH_OUT` is the in-container path each script must write. Exit code 0
means the stage ran cleanly; benchmark failures belong in JSON, not in the exit
code.

## Stage Contracts

Correctness uses a single judge stage. The anti-cheat is that the agent never
sees the judge folder — grading runs in a fresh container over a workspace
assembled from the benchmark scaffolding plus only the agent's declared output:

```json
"output": { "files": ["solution.py"] }
```

By default, Metabench runs `judge/run.sh`. The command receives the assembled
workspace as `$METABENCH_WORKSPACE` (`/workspace`), the benchmark judge folder at
`/benchmark` (read-only, and the working dir), the suite `_shared/` at
`/_shared`, fixtures at `$METABENCH_INPUTS`, and writes test JSON to
`$METABENCH_OUT`. Set `judge.command` only for a wrapper command; it must still
invoke `judge/run.sh`. The judge both builds/runs the agent's (untrusted) output
and grades it — the agent never gets a container that also has fixtures.

`output.includeWorkspace` (default `false`) picks how the judge workspace is
assembled: `false` overlays ONLY the declared `output.files` (strongest
anti-cheat); `true` copies the agent's full post-run workspace instead, for
multi-file solutions — the agent then controls the whole build tree, so it's
opt-in per benchmark. Either way the judge folder and fixtures always come from
`/benchmark`, never the agent.

`judge.sandbox` defaults to `true`, adding `--network=none` to the judge
container; set it `false` only when grading legitimately needs network.

| Stage | Toolchain image | Mounts | Network | Output |
|---|---|---|---|---|
| agent | composed agent (benchmark image + harness CLI) | image `/workspace`, config mounts only | per `network` policy | agent's `output.files` |
| judge | benchmark image, no CLI | image `/workspace`, `/benchmark` ro, `/_shared` ro, `/out` rw | none by default (`judge.sandbox`) | test JSON |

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

If the agent stage exits non-zero or times out, the repeat is scored as
`agent_error` with completion zero. If the judge stage fails (e.g. emits invalid
JSON), the repeat is recorded as `infra_error`; other repeats continue, and
infra repeats are excluded from summary stat blocks.

## Agent Network Control

A benchmark can restrict what the agent may reach while it solves, via an
optional `network` block on the manifest:

```jsonc
"network": { "mode": "model-apis", "allow": ["internal.host"], "deny": ["claude.ai"] }
```

- `"open"` (default) — containerized harness with unrestricted egress.
- `"model-apis"` — containerized harness with egress through an allowlisting
  proxy for the harness profile's model/auth APIs plus explicit `allow` hosts.
- `"none"` — same container boundary with no egress.

Real harnesses are always containerized with the workspace copied into their
runtime image. The `network.sandbox` flag is retained for provenance and
trusted/manual paths.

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

- `benchmark.json` — manifest declaring the benchmark `id`, optional
  `description`, root `language`, `output` (declared files and/or
  `includeWorkspace`). Docker is required; add `judge.command` only for a
  non-default wrapper around `judge/run.sh`, and add a `docker` block only for
  non-default image, target, mount, or run-arg behavior.
- `prompt.md` by default, `prompt`, or `prompt_source` — task prompt handed to
  the solver agent.
  `prompt_source` currently supports GitHub issues:
  `{ "type": "github_issue", "url": "https://github.com/owner/repo/issues/123",
  "snapshot_file": "issue-snapshot.json" }`. When `snapshot_file` is present,
  validation and runs use the committed snapshot without network; otherwise
  Metabench fetches the issue from the GitHub API and records the rendered prompt
  digest in each result.
- `workspace/` by default, or `workspace: { "type": "git", ... }` — starting
  workspace. Git workspaces clone a URL or local repo, optionally check out
  `ref`, and strip `.git` history by default before copying files into each
  repeat's workspace.
- `judge/judge.*` — the single grading script; builds/runs the agent's output
  AND grades it, writing test JSON.
- `judge/` fixtures — any files needed by the judge, read via `$METABENCH_INPUTS`.
- `Dockerfile` — per-benchmark image used for both the agent and grading stages.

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
