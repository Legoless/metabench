> Maintenance note: `AGENTS.md` and `CLAUDE.md` must stay 1:1 copies of each other. When editing either file, update the other with the exact same change.

# metabench — agent guidance

Benchmark framework for AI agent harnesses and models. Runs a harness against a
coding task, captures cost (wall-clock, tokens, dollars), then validates the
generated output as completion plus an optional deterministic score.

## Layout

- `src/` — TypeScript source. Compiled to `dist/` via `npm run build`.
  - `cli.ts` — commander entry, `metabench run|list|report`
  - `runner/orchestrator.ts` — benchmark pipeline
  - `runner/stage.ts` — pure stage planning, isolation profiles, timeouts, and
    shell-contract enforcement
  - `adapters/` — pluggable harness adapters
  - `benchmarks/` — manifest schema, discovery, validation
  - `results/` — result schemas, writers, aggregation, report rendering
  - `util/` — exec, env, fs helpers
- `benchmarks/` — pluggable benchmark folders. They are invoked by shell
  contract only; do not import from `src/`.
- `results/` — per-run output, gitignored.
- `bin/metabench.js` — thin shim that loads `dist/cli.js`.

## Metrics

Each scored repeat exposes only:

- `correctness.completion` — normalized 0-100%.
- `correctness.score` / `score_label` — optional deterministic benchmark metric.
- `run_cost` — wall-clock seconds, tokens, and USD.

Score is not universal. Reports always emit cost-vs-completion chart points and
emit cost-vs-score points only for summaries whose benchmark produced a score.

## Shell Contracts

Benchmark scripts write JSON to `$METABENCH_OUT`. Exit code 0 means the stage ran
cleanly; non-zero exit, signal kill, or timeout is a contract violation enforced
by `StageError`.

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

`completion`, `score`, and `score_label` are optional in script output.
Completion defaults to `passed / total * 100`; score is included only when the
benchmark has a meaningful deterministic scalar.

Stages that run the agent's code (`respond` or legacy `test`) fail as
`exit_reason: "agent_error"` and score completion zero. Trusted `judge` or
`oracle` failures are infrastructure errors; the repeat records
`exit_reason: "infra_error"`, writes `error.json`, preserves its workspace, and
the run continues. Infra repeats are excluded from summary stat blocks.

## Docker Execution

Docker is enabled by default. A benchmark uses its `Dockerfile` even when the
manifest omits a `docker` block. Only `--no-docker` or
`"docker": {"enabled": false}` opts out. Host execution prints a warning and is
not sandboxed.

The runner mounts the workspace at `/workspace`, the benchmark dir at
`/benchmark`, the suite `_shared/` at `/_shared` where trusted stages need it,
and the writable output directory at `/out`.

Per-stage timeouts live in `src/runner/stage.ts` and can be overridden with
`timeouts_seconds` for active stages: `test`, `respond`, `judge`, and `oracle`.

## Pipeline

For every configured harness and benchmark:

1. Build the benchmark Docker image.
2. Create the harness container and install the harness/config into it.
3. Run the harness inside Docker so it writes generated output.
4. Create a fresh benchmark container and install the generated output into it.
5. Install/run the benchmark grading code in that container.
6. Write completion, optional score, and cost results.

Matrix runs then write `report.json` and `report.md` with cost-vs-completion and
cost-vs-score chart data.

## Isolation

Use benchmark `runCommand` for single-stage judge benchmarks or
`respond_command` + `judge_command` when agent code must be separated from
trusted judging:

- `respond` runs the agent's code with the workspace and expected-free inputs.
  It does not mount `/_shared`, masks `/benchmark/reference`, and uses
  `--network=none`.
- `judge` is trusted. It sees fixtures and response outputs, mounts no
  workspace, and uses `--network=none`.
- `oracle` is optional and trusted. It runs reference code over seeded generated
  inputs to produce `truth.json` for the judge.

`runCommand` runs after harness output exists. If an instruction omits
`runCommand`, the harness completion JSON must provide one; harness-provided
commands are only run in a clean Docker grading stage. If the instruction already
specifies `runCommand`, the harness must not return `runCommand`.

The harness phase is a separate trust boundary. Trusted adapters such as `echo`
may receive `benchmarkDir`; real agent adapters solve blind. A tamper check
fingerprints the benchmark dir plus `_shared/` before and after `adapter.run`;
mismatch skips grading as an agent error.

## Workspace Repos

An instruction can source the starting workspace from `workspace_repo`. The runner
materializes it once per run, pins the resolved commit, and erases history by
policy:

- `strip` — remove `.git` entirely.
- `squash` — re-init a fresh single-commit repo.
- `keep` — preserve full history; this weakens anti-cheat and is flagged.

If upstream history contains the answer, use a local mirror with a pinned ref or
grade through `reference.oracle_command`.

## Agent Network Control

A benchmark can define `network` on the manifest or instruction:

- `open` — default host network path.
- `model-apis` — containerized harness with egress through an allowlisting proxy.
- `none` — containerized harness with no egress.

`network.sandbox: true` containerizes the agent with only `/workspace` mounted,
independent of egress mode. Restricted network modes require Docker and fail
loudly if Docker is disabled.

## Cost And Comparability

`run_cost.computed_cost_usd` is computed from tokens and the versioned price table
when the model is known. Override with `METABENCH_PRICES_FILE`.

Pin models with `--model` or `METABENCH_*_MODEL` for comparable cost identity.
Reports warn when rows mix benchmark content, Docker/isolation mode, or network
policy.

## Harnesses

- `echo` copies a reference solution into the workspace and is trusted.
- `claude-code` builds an isolated `CLAUDE_CONFIG_DIR` for plugin/skill/MCP runs
  and requires explicit auth env.
- `codex` builds an isolated `CODEX_HOME`, seeds auth from explicit env, and runs
  `codex exec`.
- `opencode` builds isolated config/data homes and runs `opencode run`.

Bare and augmented harness runs must not silently read host credentials or host
config unless the user explicitly creates a harness profile from local config.

## Constraints

- Benchmarks must not import from `src/`; use the shell contract only.
- Adapters must populate `AdapterRunResult` fully; the runner handles file diffs.
- New benchmarks live under `benchmarks/<suite>/<task>/`.
- Swift solutions must be Linux-portable for container grading. Guard
  platform-specific imports/APIs with `#if canImport(...)`.
- The workspace ignore list is centralized in `src/runner/ignore.ts`.

## Verification

Before claiming completion, run the smallest relevant checks:

```sh
npm run build
npm test
```

For docs/landing changes, also run the docs package checks/build from `docs/`.
When showing the landing page, start or reuse the Vite dev server and leave it
running so the user can hot refresh.
