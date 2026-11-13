# Metabench — agent guidance

Benchmark framework for AI agent harnesses and models. Runs a harness against a
coding task, captures cost (wall-clock, tokens, dollars), then validates the
generated output as completion plus an optional deterministic score.

## Constraints

- Benchmarks must not import from `src/`; use the shell contract only.
- Adapters must populate `AdapterRunResult` fully; the runner handles file diffs.
- New benchmarks live under `benchmarks/<suite>/<task>/`.
- A benchmark task root holds only `benchmark.json` and the files/dirs its
  manifest references (prompt, Dockerfile, `judge/`, `workspace/`, snapshots,
  mounts, judge.command scripts); `benchmark validate` errors on any other
  root entry.
- `judge/run.sh` must be executable — the judge stage runs it directly, so a
  missing exec bit is a validation error, not a warning. `benchmark validate`
  also existence-checks judge helper files referenced from `judge.command` and
  `judge/run.sh`.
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

## Layout

- `src/` — TypeScript source. Compiled to `dist/` via `npm run build`.
  - `cli.ts` — commander entry, `metabench run|grade|report|harness|benchmark|cloud`
  - `cloud/` — fleet planner and cloud VM providers
  - `runner/orchestrator.ts` — benchmark pipeline
  - `runner/stage.ts` — pure stage planning, isolation profiles, timeouts, and
    shell-contract enforcement
  - `adapters/` — pluggable harness adapters
  - `benchmarks/` — manifest schema, discovery, validation
  - `results/` — result schemas, writers, aggregation, planned consumption, snapshots, report rendering
  - `util/` — exec, env, fs helpers
- `benchmarks/` — pluggable benchmark folders. They are invoked by shell
  contract only; do not import from `src/`.
- `harnesses/` — built-in harness profile bundles loaded by default.
- `clouds/` — built-in cloud provider profiles (`digitalocean.json`).
- `results/` — per-run output, gitignored.
- `bin/metabench.js` — thin shim that loads `dist/cli.js`.

## Metrics

Each scored repeat exposes only:

- `correctness.completion` — normalized 0.0–1.0 fraction.
- `correctness.score` — optional deterministic benchmark metric.
- `run_cost` — wall-clock seconds, tokens, and USD availability, plus an optional per-model
  `models` breakdown when the harness attributed usage to the models it invoked
  (claude-code subagents, kimicode journals, opencode multi-model steps, custom
  usage files).
  Consumers fall back to the flat totals + `harness.model` when it is absent.

Each repeat writes exactly two reporting records. `run.json` is finalized from
the harness adapter's output before grading and owns run identity, provenance, the agent
claim, and `run_cost`; it is rewritten with the final `exit_reason` after
grading. `judge.json` is only the judge's `$METABENCH_OUT` payload
(`completion`, optional `score`, optional `duration`, and optional `details`)
with no host provenance added. Report collection joins the sibling files into the raw
`metabench/result/v1` repeat carried by `report.json`. An infra-errored repeat
whose agent finished keeps its real spend in `run.json` instead of zeros.
Before grading, every declared `output.files` entry that exists is copied to
`<repeat>/output/` (`artifacts.outputs: "output"`), so outputs survive success,
`agent_error`, and later infra errors. The judge container's `/workspace` is
copied to `<repeat>/judge/` (`artifacts.judge_workspace`) before that container
is removed, including files the judge builds. Adapters also archive redacted
internal session journals, subagent transcripts, and tool-output sidecars from
their isolated run homes into `<repeat>/sessions/` (`artifacts.sessions:
"sessions"`) before home cleanup, excluding credentials, account logs (such as
`agy.log`), and SQLite databases. Like a preserved `<repeat>/workspace`,
`output/`, `judge/`, and `sessions/` are redacted and never read by report
collection.

Every new execution must resolve a valid `harness.settings.effort` before image
composition or model activity. Native adapters use the setting actually passed
through their config, arguments or environment; custom profiles must declare it.
Use `not_applicable` only for an explicitly declared lack of an effort control,
distinct from native `none` (zero reasoning). Cloud preflight validates the
selected worker env file, not the operator's ambient effort settings. Historical
records without settings remain readable; do not invent a level for them.
Record known Ultracode state as an explicit boolean, retaining unknown as absent.
Never include raw arguments, configuration values or credentials in settings.

`cost_usd_available: false` means the dollar figure is unknown, not zero —
codex, musecode and antigravity never report USD, a custom harness may omit `cost_usd` (optional in its
usage payload), and a harness whose stream ends before its terminal cost event
does not record a genuine zero. `usage_complete: false` separately means token
capture is missing or partial: raw counters remain diagnostic, while token,
model, and derived-cost statistics exclude that repeat. A per-model
`models` breakdown that sums to meaningfully less than the flat totals is
treated as partial attribution: comparable cost falls back to the flat totals.

Score is not universal. The viewer derives cost-vs-completion points for every
entry and cost-vs-score points only for summaries whose benchmark produced a score.

`exit_reason: "model_refusal"` records a provider policy block — the request was
never attempted, so it is not a coding outcome. Alongside `infra_error` it is
listed in `UNSCORED_EXIT_REASONS` (`src/results/aggregate.ts`, mirrored in the
viewer) and excluded from every stat block, while still appearing in `repeats`
and the `exit_reasons` histogram. Scoring a refusal zero reads as "the model
cannot do this", which is a different and false claim. Because runs set
`CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK`, the subtype that actually fires is
`model_refusal_no_fallback` — detect both.

`summary.execution` also carries the degradation flags that used to be captured
per repeat and dropped: `proxy_denied` (the egress allowlist denied requests, so
the harness may have been crippled rather than weak), `model_unrecognized` (the
harness fell back off the pinned model, so the row is not the model it claims),
and `no_model_activity` (no repeat succeeded and no tokens reached a model — the
CLI likely never ran, so the 0% is not a measurement). Each renders as a
`WARNING` row.

A stat block with `n: 0` means no repeat was measured; renderers show `-`, never
`0`. `--repeats <n>` (default 1, max 100) sets repeats per cell. Agents are
stochastic and most bundled judges are pass/fail, so a single repeat cannot
separate two harnesses; a lone draw renders as `mean (n=1)` rather than a bare
mean that reads as a point estimate.

Planned consumption is a separate read-time view. `run --dry-run` (and the start
of a real run) writes `plan.json` (`metabench/plan/v1`) with the intended matrix
and per-repeat rates taken from prior scored results when `--history` or an
existing results dir provides them. Missing rates stay unavailable (`-`), not
zero. `metabench report consumption --window week|hour` and the viewer derive
UTC weekly and hourly planned-vs-actual buckets from that plan plus raw
timestamps — they do not persist rolled-up spend on `run.json`. Each bucket
and the total also carry usage fractions (actual ÷ planned) for cost, tokens,
wall-clock, and repeats; missing planned rates stay `-`, not 0%. A serial
capacity plan places cells at `planned_start` and stacks each cell's planned
wall-clock; weekly/hourly actuals use each repeat's `timestamp`. Weekly (and
hourly) reports freeze a before/after snapshot pair so period usage is
after − before, not a live re-sum of whatever files are on disk. `run` snapshots the completing harness immediately after `run.json` is
written and before the judge starts, so spend is frozen without waiting on
grading. `report consumption` still snapshots every supported harness
(`listAdapters()`, plus any extra names in the plan or results). Each harness
owns `snapshots/<harness>/weekly/<ISO-week>/{before,after}.json`. The
week-open `before.json` is never overwritten; a missing one inherits that
harness's latest earlier `after.json` (so a gap week does not re-count old
spend), or starts empty. Period usage is
delta actual ÷ current planned.

## Shell Contracts

Benchmark scripts write JSON to `$METABENCH_OUT`. Exit code 0 means the stage ran
cleanly; non-zero exit, signal kill, or timeout is a contract violation enforced
by `StageError`.

Test JSON:

```json
{
  "completion": 0.775,
  "score": 77.5,
  "duration": 0.12
}
```

`completion` is required — correctness as a `0.0`–`1.0` fraction (`1.0` = perfect,
`0.0` = total failure), the sole correctness signal. `score` and `duration` are
optional; score is included only when the benchmark has a
meaningful deterministic scalar. `details` is an optional flat object of
finite-number, string, or boolean values (no nesting), carried into
`correctness.details` as information only (never scored); unknown keys are rejected.

**Judges must be deterministic.** `completion` (and `score`, when emitted) must be
a pure function of the agent's output files plus the committed fixtures. A judge
must not let its verdict depend on wall-clock time, host CPU speed, core count or
load, the network, locale or timezone, filesystem or hash iteration order, or
randomness. `duration` is reported for information only and must never feed
`completion` or `score` — a stage timeout is a crash guard, not a scoring
threshold, so give it orders of magnitude of headroom. A benchmark that genuinely
measures speed must normalise against a reference workload timed in the same
container in the same run, never against an absolute figure.

This matters more than it looks: a judge whose verdict wobbles reports its own
noise as the AGENT's variance across `--repeats`, which is the hardest kind of
wrong number to spot from outside. `metabench run --verify-judge` grades every
repeat twice over the same agent output and aborts when the two verdicts differ;
run it when authoring or changing a judge. It doubles grading cost, so it is off
by default.

One deliberate exception: `mining/randomx`'s frozen driver runs the agent's code
on concurrent tasks and hashes each group's first vector twice, emitting
`<nondeterministic>` when they disagree. That detects nondeterminism in the
AGENT's implementation, which is the task; a correct solution still grades
identically every time.

The agent phase (Room A) runs the agent's CLI and is scored separately. Grading
runs in Room B (the benchmark image, no CLI): the agent's declared `output.files`
are copied into clean scaffolding, then the single `judge.command` runs in ONE
container — it builds/runs the agent's output AND grades it, writing the test
result to `$METABENCH_OUT` while reading fixtures from `$METABENCH_INPUTS`. A
non-zero exit there scores completion zero (the agent's output failed to
build/run/grade). A trusted stage that dies on infrastructure (e.g. the judge
emits invalid JSON) records `exit_reason: "infra_error"`, writes `error.json`,
preserves its workspace, and the run continues; infra repeats are excluded from
summary stat blocks.

## Docker Execution

Docker is required. A benchmark uses its `Dockerfile` even when the manifest
omits a `docker` block. There is no supported host-execution mode.

The runner copies the active workspace into the container image at `/workspace`,
mounts the benchmark dir at `/benchmark`, mounts the suite `_shared/` at
`/_shared` where trusted stages need it, and mounts the writable output
directory at `/out`.

The agent and the grading stages derive from the SAME benchmark image, then
Metabench adds the per-role runtime layers. The benchmark image build produces
two container roles:

- The **agent container** runs in the *composed agent image* — the benchmark
  agent-stage image with the harness CLI layered on (`ensureComposedAgentImage`).
  Metabench copies the Room A workspace into a per-repeat runtime image at
  `/workspace`, then the agent solves there. Node is bootstrapped into the
  composed layer only when the benchmark image lacks it; a non-apt base image
  must preinstall Node.
- The **judge container** (Room B) runs the benchmark image WITHOUT the CLI. It
  gets a clean grading workspace copied into a per-repeat runtime image (fresh
  scaffolding + the agent's copied `output.files`, or the whole workspace when
  `output.includeWorkspace` is set) plus the judge folder, and runs the single
  `judge.command` — which builds/runs the agent's output AND grades it — in one
  container. After `judge.command` finishes, that container's `/workspace` is
  copied to `<repeat>/judge/` before the container is removed.

The agent-stage image is passed to `adapter.describe()` via
`DescribeContext.agentImage`; composition happens there, once, outside the timed
loop.

Per-stage timeouts live in `src/runner/stage.ts`; benchmarks can override them
with `agent.timeout` and `judge.timeout`.

Post-run cleanup is `metabench run --cleanup <none|container|full>` (env
`METABENCH_CLEANUP`, policy in `src/runner/cleanup.ts`). The default
`container` removes every per-run container and per-repeat scratch image but
keeps the cached benchmark/agent images; `full` also removes every image the
run built, after the whole matrix (combos share the benchmark image); `none`
keeps per-run containers and images for debugging. Timed-out containers are
still stopped in `none`, and the egress gateway is always torn down. A kept
agent container's recorded config includes forwarded auth env (`docker
inspect`), so `none` is local-debugging only; its leftovers can also block a
later `full` from reclaiming cached images on graphdriver engines (commit
children) until pruned. Deep seams read the mode via non-throwing
`keepContainers()`; only `metabench run` validates it strictly.

Normal cleanup runs in `finally` blocks, which a hard kill (SIGKILL, power loss)
skips. So every container, image, network, and credential-bearing temp directory
Metabench creates is also recorded in an ownership journal under a private
per-user directory in the OS temp dir (`METABENCH_CLEANUP_JOURNAL_DIR` overrides
it), and dropped from the journal once cleanup succeeds. `metabench run` reaps
the journals of dead owners before it starts; entries belonging to a live process
are left alone, including an image another run is still building on. Reapable
paths are only direct `metabench-*` children of the temp dir — never a nested or
outside path.

## Pipeline

For every configured harness and benchmark:

1. Build the benchmark Docker image (the answer-free agent-stage image).
2. Compose the agent image: layer the harness CLI onto that benchmark image and
   synthesize the harness config home.
3. Copy the Room A workspace into a per-repeat agent runtime image, run the
   agent container there, then copy `/workspace` back out after the container
   exits.
4. Copy only the agent's declared `output.files` (or the whole workspace when
   `output.includeWorkspace` is set) into a fresh copy of the benchmark
   scaffolding (the Room B grading workspace).
5. Copy the Room B grading workspace into a per-repeat judge runtime image, then
   run the single `judge.command` — which builds/runs the agent's output AND
   grades it — over that image workspace and the judge folder, reading fixtures
   from `$METABENCH_INPUTS` and writing `judge.json` to `$METABENCH_OUT` in a
   private output directory.
6. Write completion, optional score, and cost results.

The agent phase (step 3) has a 30-minute deadline. A benchmark can override it
in seconds with `agent.timeout`; `METABENCH_AGENT_TIMEOUT_MS` is the runtime
override. Manifest timeouts are capped at 2,147,483 seconds and the runtime
override at 2,147,483,647 milliseconds so Node cannot overflow the deadline
timer. On expiry the harness CLI is killed and EVERY adapter records
`agent_error`, returning the timed-out workspace for grading. A timeout is the
agent running out of clock, not an infrastructure fault: routing it to
`infra_error` would drop the repeat from the statistics for some harnesses while
grading it for others, so the same event must never be classified two ways.

In step 5, Metabench retains the named judge container long enough to inspect
its trusted Docker state: failures before the container
command completed are `infra_error`, while any verified container-command
failure (including exit 125 or daemon-like stderr) scores completion 0. A
restricted-mode repeat prints `proxy_denied=N` when the egress gateway denied
requests.

Matrix runs then write `report.json` with the raw per-repeat results — each
`run.json` is joined with its sibling `judge.json` at collection time; the viewer
aggregates them and derives the cost-vs-completion and cost-vs-score points when
opened. Matrix ergonomics: `run --dry-run` prints the harness × benchmark
expansion with no spend and writes `plan.json` next to `--report-out` (default
`<results>/report`), slugs/harnesses are resolved up front (a typo aborts
at combo 0), progress prints `[k/N]` per combo, `--model` is rejected with
multiple harnesses, `--report-out` redirects the report (default
`<results>/report`), and SIGINT/SIGTERM stops after the in-flight repeat (a
second signal forces exit).

## Cloud fleet

Read `docs/agents/cloud.md` before changing `src/cloud/` or `clouds/`, running
any `metabench cloud` command, `metabench grade` or `run --skip-judge`, or
setting a benchmark's `resources.class` (fleet lifecycle, signals,
fetch/destroy recovery, local judging, heavy benchmarks).

## Isolation

Correctness uses the benchmark's single `judge.command`. The local isolation
boundary keeps grading material out of Room A:

- The **agent** (Room A) solves inside a per-repeat image with the workspace
  physically copied to `/workspace`. It never mounts `/benchmark`, so it never
  sees the judge folder, fixtures, or answers.
- **Grading** (Room B) runs the benchmark image WITHOUT the CLI. A clean grading
  workspace is assembled from the benchmark scaffolding with ONLY the agent's
  declared `output.files` overlaid, then copied into a per-repeat judge image —
  so the agent can influence grading solely through those files, never the
  harness/build scaffolding. The single `judge.command` then runs over that
  image workspace, building/running the agent's output AND grading it, with the
  judge folder and committed fixtures from `/benchmark` present (fixtures at
  `$METABENCH_INPUTS`, `judge.json` to `$METABENCH_OUT`). `judge.sandbox`
  (default true) runs it in a `--network=none` container.

An instruction's `output.includeWorkspace` picks how Room B is assembled: false
(default, above) overlays ONLY the declared `output.files`; true copies the
agent's FULL post-run workspace (for multi-file solutions), letting the agent
control the whole build tree — a weaker anti-cheat boundary, so it is opt-in per
benchmark. Either way the judge folder and fixtures come from `/benchmark`, never
from agent-authored files.

Room B executes agent-authored code — `judge.command` builds and runs the
agent's output — so masking the answers is the FRAMEWORK's job, not each
benchmark's. `src/runner/answers.ts` writes an answers-stripped copy of the
resolved fixtures (every key whose name starts with `expected`, recursively) and
`runJudge` mounts THAT as `$METABENCH_INPUTS`. The variable is inputs-only by
construction, so a new benchmark inherits the guarantee without writing any
code; the full fixtures stay readable at `/benchmark` for the trusted grader.
Non-JSON fixtures are refused rather than mounted unmasked.

A judge must therefore never assign `METABENCH_INPUTS` itself — re-pointing it
at `judge/fixtures.json` hands the answer key back to the agent's own program,
which then scores 1.0 without computing anything. The framework cannot prevent
that from inside a judge script, so `benchmark validate` errors on any
`METABENCH_INPUTS=` assignment in `judge/*.sh` (reading it is fine).

Two defences sit on top for the paths the masked variable does not cover:
Node/Python/Ruby `respond.*` helpers strip every `METABENCH_*` variable from the
solver's environment (so it cannot reach `$METABENCH_OUT` either), the Swift
judges, whose agent code is linked into `MetabenchHarness` and reads `argv`, pass
it `judge/strip_answers.swift` output under `env -u`, and the anko and astropy
judges run the step that loads agent code (`anko_check.go`, `respond.py`) under
`env -u METABENCH_OUT -u METABENCH_INPUTS -u METABENCH_WORKSPACE`, emitting raw
results that a trusted grader compares. Full enforcement of the
remaining channel needs privilege separation in Room B: agent code and the
grader still run as the same user, so agent code can still overwrite the
grader's files. `src/test/answers.test.ts` and
`src/test/public-benchmark-judges.test.ts` pin both halves — a fixture-reading
solver scores 0, an honest one still scores 1.

Non-mounting does not make committed public fixtures secret: bundled fixtures,
answers included, are public in git AND in the npm package. Bundled benchmarks
explicitly use `model-apis`, also the default, to block direct non-model egress,
but that proxy filters by hostname only (see Agent Network Control), so it does
not keep public fixtures from an agent. Cases that must remain secret belong
outside the public repository and package and must be injected only during
grading. This boundary also does not stop an agent's output from reading
fixtures at runtime while `judge.command` executes it.
`runCommand` is unsupported. Harness completion JSON must not include it.

The harness phase is a separate trust boundary. Trusted adapters such as `echo`
may receive `benchmarkDir`; real agent adapters solve blind. A tamper check
fingerprints the benchmark dir plus `_shared/` before and after `adapter.run`;
mismatch skips grading as an agent error.

## Workspace Repos

An instruction can source the starting workspace from `workspace.type: "git"`. The runner
materializes it once per run, pins the resolved commit, and erases history by
policy:

- `strip` — remove `.git` entirely.
- `squash` — re-init a fresh single-commit repo.
- `keep` — preserve full history; this weakens anti-cheat and is flagged.

If upstream history contains the answer, use a local mirror with a pinned ref.

## Agent Network Control

A benchmark defines `network` on its manifest:

- `open` — unrestricted egress inside the harness container.
- `model-apis` (default) — containerized harness with egress through an allowlisting proxy.
- `none` — containerized harness with no default egress; explicit `allow` hosts still apply.

The proxy checks only the CONNECT hostname; it does not inspect TLS or SNI, so
an allowlisted host on a shared CDN can front other origins on that CDN.

Real harnesses are always containerized with the workspace copied into their
runtime image.

## Cost And Comparability

Cross-harness comparable cost is derived at read time from the raw `run_cost`
tokens × the versioned price table (not persisted on each result): the viewer and
the CLI report price the tokens when they aggregate. Override the table with
`METABENCH_PRICES_FILE`. `report consumption` prices planned and actual tokens
the same way. Weekly and hourly buckets are UTC (ISO week). Period usage is
the after − before snapshot delta per supported harness, not a live re-sum of
files on disk.

Pin models with `--model` or `METABENCH_*_MODEL` for comparable cost identity.
Reports warn when rows mix benchmark content, Docker/isolation mode, or network
policy.

## Harnesses

- `echo` copies a reference solution into the workspace and is trusted. It is
  registered only when `METABENCH_TEST_ECHO_ADAPTER=1` is set. The
  reference lives in `judge/reference/` (mirroring the declared `output.files`),
  which is trusted and mounted only in Room B, so the agent never sees it. It
  exists to prove the judge can actually award 1.0 at zero cost — a judge never
  scored against a known-good solution is a silent floor on every harness's
  score. Every bundled benchmark ships one except the three Swift kernels
  (`coingen/cn0`, `coingen/cn1`, `mining/randomx`), whose judges are anchored
  by upstream-verified fixture vectors instead.
- `custom` harnesses are hand-authored bundles (a `harnesses/<name>/` dir with
  `harness.json` + `Dockerfile`) whose Dockerfile builds `FROM ${BASE_IMAGE}`.
  Author one with the bundled `create-custom-harness` skill
  (`metabench harness install-skill`).

Read `docs/agents/harnesses.md` before changing an adapter in `src/adapters/` or
a profile in `harnesses/`, authoring a custom harness, or running
`harness validate <name>` (per-CLI install, flags, auth files, usage capture,
the custom usage-file contract and their gotchas).

Each real harness runs in the composed agent image — the benchmark's agent-stage
image with the harness CLI layered on, built once per benchmark in `describe()`
and captured for provenance. Trusted `echo` is not containerized and runs no CLI.

Built-in auth for `codex`, `grok`, and `musecode` prefers the standard credential
file (ChatGPT plan / SuperGrok / Muse Code login) over exported environment or
caller-CWD `.env` API keys; other harnesses still prefer explicit env, then the
credential file. When a `musecode` file login is used, `META_API_KEY` is neither
forwarded nor inherited from the host shell. `antigravity` prefers
`METABENCH_ANTIGRAVITY_OAUTH_TOKEN` over its token file, so a cloud worker can
authenticate from the env file alone.
Only the auth artifact is copied into the isolated home; host settings, plugins,
history, and other config are never copied. On macOS a Claude Keychain-only login
is read into the isolated home; if that fails, use an environment token or an
explicit `METABENCH_CLAUDE_CONFIG_DIR`. Codex keyring-only logins and macOS Muse
Code Keychain logins still cannot be copied; use an environment token, or an
explicit `METABENCH_*_HOME` containing file-backed auth. Kimi Code uses only the explicit
`KIMI_MODEL_*` API channel for automation.

For an explicitly authorized serialized Codex quota runner,
`METABENCH_CODEX_PERSIST_AUTH=1` saves refreshed ChatGPT `auth.json` back to the
explicit `METABENCH_CODEX_HOME` source and adapter seed before removing the
isolated run home. The owned source directory must be 0700 and its regular,
nonsymlink auth file 0600. API auth and account/session changes are rejected;
writeback failure stops subsequent repeats. Only auth is persisted, never
settings or history. Do not share a refresh-token session across concurrent
workers, and do not fall back to paid API authentication on quota exhaustion.
