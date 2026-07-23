# Metabench

Benchmark framework for AI agent harnesses and the models behind them. It runs
a harness against a coding task in Docker, then grades the output in an
isolated judge container. Each run records:

- **Completion** — normalized 0.0–1.0 correctness fraction from the benchmark judge.
- **Score** — optional deterministic scalar, only for benchmarks that define one.
- **Cost** — wall-clock seconds, tokens, and USD (priced from tokens at read time;
  override with `METABENCH_PRICES_FILE`).

## Install

```sh
npm install
npm run build
npm link   # puts the `metabench` CLI on your PATH
```

Requires Node ≥ 24 and a running Docker daemon. Without `npm link`, use
`node bin/metabench.js`.

## Quick start

```sh
metabench benchmark list
metabench benchmark view                   # interactive benchmark + file browser
metabench run --harness claude-code --benchmark examples/sha256-node --model sonnet
metabench run --all --harness codex --results-dir results
metabench report merge results/ --out results/report
metabench report view results/report      # interactive cost-vs-completion viewer
```

Other useful commands: `benchmark view [--no-open]`,
`benchmark validate [<suite>/<task>] [--deep]`,
`harness create <name> --type <cli>`, `harness validate`,
`benchmark install-skill` / `harness install-skill` (install authoring skills).
Pass `--json` before any command for parseable output.

## Harnesses

- `claude-code` — runs Claude Code, capturing token/cost/transcript data.
- `codex` — runs `codex exec` from an isolated `CODEX_HOME`.
- `grok` — runs the xAI Grok CLI from an isolated `GROK_HOME`; prefers
  `XAI_API_KEY`, otherwise copies `~/.grok/auth.json`. The built-in profile
  selects `grok-4.5` at high effort; token/USD usage comes from headless
  streaming-json.
- `kimicode` — runs Kimi Code 0.27.0 through the explicit `KIMI_MODEL_*` API
  channel at maximum thinking and K3's 1M-token context from an isolated
  `KIMI_CODE_HOME`; the built-in profile selects `kimi-k3` at
  `https://api.moonshot.cn/v1` through the OpenAI-compatible provider, and token
  usage comes from its internal journal.
- `opencode` — runs `opencode run` from isolated config/data homes.
- `custom` — a hand-authored bundle (`harness.json` + its own `Dockerfile`) for
  benchmarking any other agent CLI. Author one with the `create-custom-harness`
  skill (`metabench harness install-skill`).

Built-in profiles live in `./harnesses/<name>/`; add your own under
`./.metabench/harnesses/<name>/` (project) or `~/.metabench/harnesses/<name>/`
(global) — project resolves before home, built-ins fill in defaults.
`$METABENCH_HOME` (or `--root-dir`) points at an alternate config root.
Profiles can carry a default model, skills, plugins, MCP servers, and config.

### Authentication

Auth precedence: exported environment, then `.env` in the invoking directory,
then the CLI's standard credential file. Per repeat, Metabench builds a
disposable credential home and copies in only the required artifact
(mode 0600) — host settings, plugins, and history are never copied.

| Harness | Explicit variables | Automatic credential file |
|---|---|---|
| Claude Code | `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN` | `${CLAUDE_CONFIG_DIR:-~/.claude}/.credentials.json` |
| Codex | `OPENAI_API_KEY`, `CODEX_ACCESS_TOKEN` | `${CODEX_HOME:-~/.codex}/auth.json` |
| Grok | `XAI_API_KEY` | `${GROK_HOME:-~/.grok}/auth.json` |
| Kimi Code | `KIMI_MODEL_API_KEY`; optional `KIMI_MODEL_*` endpoint overrides | none |
| OpenCode | provider keys (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, …) | `${XDG_DATA_HOME:-~/.local/share}/opencode/auth.json` |

Keychain/keyring-only logins can't be copied; use an environment token or point
`METABENCH_CLAUDE_CONFIG_DIR` / `METABENCH_CODEX_HOME` / `METABENCH_GROK_HOME` /
`METABENCH_OPENCODE_HOME` at a home with file-backed auth. Kimi Code subscription
and OAuth credentials are intentionally not forwarded: Kimi's subscription
terms prohibit non-interactive batch use. Configure an automation-permitted API
or local deployment with `KIMI_MODEL_API_KEY`. The built-in profile supplies
`kimi-k3`, `https://api.moonshot.cn/v1`, and provider type `openai`; optional
`KIMI_MODEL_BASE_URL`/`KIMI_MODEL_PROVIDER_TYPE` and `KIMI_MODEL_NAME` (or
`METABENCH_KIMICODE_MODEL`) override those defaults. Metabench derives Kimi
token counts from its internal usage journal; when the endpoint exposes no
machine-readable USD total, raw adapter cost stays unavailable while reports
compute comparable K3 cost from Kimi's published token rates.
Isolation is risk reduction, not secrecy — use dedicated, revocable,
least-privilege credentials.

## How a run works

1. Build the benchmark's Docker image (answer-free; used by both roles).
2. Compose the agent image: layer the harness CLI onto the benchmark image and
   prepare login/plugins/MCP against a disposable home, before timed repeats.
3. **Room A (agent)** — copy the workspace into a per-repeat runtime image and
   run the harness there. The agent never sees the judge folder or fixtures.
4. **Room B (judge)** — overlay only the agent's declared `output.files` (or the
   full workspace when `output.includeWorkspace` is set) onto fresh scaffolding,
   then run the single `judge.command` in a benchmark container with no CLI and
   no network by default (`judge.sandbox`). It builds/runs the agent's output
   AND grades it, writing test JSON to `$METABENCH_OUT`:

```json
{ "completion": 0.775, "score": 78, "duration": 0.12 }
```

`completion` is required; `score`/`duration` are optional. An agent that exits
non-zero scores `agent_error` (completion 0); a judge that dies on
infrastructure records `infra_error` and is excluded from summary stats.

Metabench cleans up after itself: per-run containers and scratch images are
removed, while cached benchmark/agent images are kept for the next run.
`run --cleanup full` also deletes the built images; `run --cleanup none`
keeps per-run containers and images in place for debugging.

The exact `docker` commands per harness are documented in
[HARNESS_DOCKER.md](HARNESS_DOCKER.md).

### Agent network control

The manifest's `network` block restricts Room A egress:

- `model-apis` (default) — allowlisting proxy for the harness's model/auth APIs
  plus explicit `allow` hosts.
- `none` — no default egress; only explicit `allow` hosts.
- `open` — unrestricted; public fixtures are then discoverable, not secret.

## Adding a benchmark

Benchmarks are pluggable folders — `./.metabench/benchmarks/<suite>/<task>/`
(project), `~/.metabench/benchmarks/` (home), or the built-in `benchmarks/`
tree — invoked purely via the shell contract, so the runner has no language
coupling. A benchmark folder contains:

- `benchmark.json` — manifest: `id`, `title`, `output` files, plus optional
  `language`/`docker`/`network`/`judge` blocks.
- `prompt.md` — task prompt (or `prompt` / `prompt_source`, e.g. a snapshotted
  GitHub issue).
- `workspace/` — starting workspace (or `workspace: { "type": "git", ... }`).
- `judge/` — `judge/run.sh` plus fixtures, read via `$METABENCH_INPUTS`.
- `Dockerfile` — base/toolchain image, often a single `FROM` line.

Scaffold one with the `create-benchmark` skill
(`metabench benchmark install-skill`), then run
`metabench benchmark validate <suite>/<task>`.

## Results

```text
results/<runId>/<suite>/<task>/
├── summary.json
└── 0/  run.json  judge.json  workspace-diff.json  transcript.ndjson
```

`run.json` records provenance, harness/model identity, and cost; `judge.json`
is the judge's output (a minimal host-written placeholder when grading was
skipped). `report merge` joins them into `report.json` as raw per-repeat
results; `report view` derives the cost-vs-completion (and, where scored,
cost-vs-score) charts when opened.

## License & security

MIT — see [LICENSE](LICENSE). Bundled benchmark suites include third-party
excerpts under their own licenses, collected in
[THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).

Metabench executes untrusted agent-authored code in Docker and copies API
credentials into isolated homes — read [SECURITY.md](SECURITY.md) for the trust
model and vulnerability reporting.
