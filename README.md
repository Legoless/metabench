# Metabench

Metabench compares AI coding harnesses and the models behind them. It runs each
harness against a coding task in Docker, grades the output in an isolated judge
container, and records:

- **Completion** — normalized correctness from `0.0` to `1.0`.
- **Score** — an optional benchmark-specific metric.
- **Cost** — wall-clock time, plus token and USD usage when available.

![Cost versus completion and score charts](.github/readme/cost-tradeoffs.jpg)

Built-in profiles support Claude Code, Codex, Grok, Kimi Code, and OpenCode.
Custom harness bundles are supported too.

## Requirements

- Node.js 24 or newer
- A running Docker daemon
- Credentials for the harness you want to run

Metabench checks exported environment variables, then `.env` in the current
directory, then the harness CLI's standard file-backed credentials.

## Install

```sh
npm install
npm run build
npm link
```

`npm link` adds `metabench` to your `PATH`. Without it, replace `metabench` in
the examples with `node bin/metabench.js`.

## Run a benchmark

```sh
metabench harness list
metabench benchmark list

metabench run --harness codex --benchmark examples/sha256-node
```

Browse tasks interactively with `metabench benchmark view`.

![Interactive benchmark browser](.github/readme/benchmark-browser.jpg)

Profiles may supply a default model; use `--model <model>` to override it. Real
harness runs may consume paid model tokens.

Results are written under `results/`. Each repeat produces a `run.json` with
provenance and cost, plus a `judge.json` with completion and any optional score
or duration.

## Compare results

```sh
metabench report merge results --out results/report
metabench report view results/report
```

The viewer derives per-harness summaries, task matrices, and cost-versus-quality
charts from the raw results. `run --dry-run` writes a `plan.json` with the
intended matrix and historical per-repeat rates; `metabench report consumption`
then shows planned vs actual spend by UTC week or hour. Each live run snapshots
the completing harness as soon as it finishes, before the judge, so weekly usage
is that harness's period delta.

Put `--json` before any command for parseable output, for example
`metabench --json benchmark list`.

## Isolation

The harness solves in **Room A**, without the judge folder or fixtures.
**Room B** starts from clean scaffolding and grades the declared output files,
or the full workspace when a benchmark explicitly opts in. It has no harness
CLI or network access by default.

Metabench places supported credentials in disposable harness homes or protected
temporary environment files. Isolation reduces risk; it does not make
credentials secret. Use dedicated, revocable, least-privilege credentials.

See [SECURITY.md](SECURITY.md) for the trust model and
[HARNESS_DOCKER.md](HARNESS_DOCKER.md) for container details.

## Add benchmarks and harnesses

Project-local additions live under `.metabench/`; user-wide additions live under
`~/.metabench/`. Install the bundled Claude Code authoring skills and validate
new benchmarks with:

```sh
metabench benchmark install-skill
metabench harness install-skill
metabench benchmark validate <suite>/<task>
```

Built-in examples live in [benchmarks/](benchmarks/) and
[harnesses/](harnesses/).

## License

MIT. See [LICENSE](LICENSE) and
[THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
