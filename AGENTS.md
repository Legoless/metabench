# Metabench — agent guidance

Benchmark framework for AI agent harnesses and models. Runs a harness against a
coding task, captures cost (wall-clock, tokens, dollars), then validates the
generated output as completion plus an optional deterministic score.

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

`metabench cloud run` fans a matrix across one Linux VM per benchmark. A
provider only creates and destroys a machine with rootful Docker and Node. That
VM then runs the existing `metabench run`, which builds the benchmark image and
grades it. Image tags are global on a daemon, so each machine runs one
benchmark and walks its harnesses serially. Harness order rotates by shard
index (shard 0 keeps the caller's order) so the fleet does not start every
machine on the same harness.

`resources.class` in the benchmark manifest is `standard` (default when
`resources` is omitted) or `heavy`. `clouds/<provider>.json` maps the class to
a machine size. Heavy is `coingen/cn0`, `coingen/cn1`, `mining/randomx`,
`deepswe/anko-default-function-arguments`, `kingdomslashers/pathways`, and
`terminal-bench/swe-bench-astropy-separability`.

DigitalOcean is the first provider (`--provider digitalocean`). The shipped
`clouds/digitalocean.json` has region, image, project, and sizes only. Account
settings (`context`, `sshKey`, `identityFile`) come from
`.metabench/clouds/digitalocean.json` or `~/.metabench/clouds/digitalocean.json`
(project wins), then from `DIGITALOCEAN_CONTEXT`, `METABENCH_CLOUD_SSH_KEY`,
and `METABENCH_SSH_IDENTITY`. `cloud run --dry-run` prints the plan without
those fields and does not call `doctl`. A real run and `cloud destroy` fail
before any API call when they are still unset. Every `doctl` invocation passes
`--context` from the merged profile.

Workers rsync the checkout instead of cloning it (excluding `.git`,
`node_modules`, and the top-level `dist`, `results`, `benchmarks/personal`, and
`.env`; path-shaped patterns are root-anchored so source directories like
`src/results/` survive), so a private checkout needs no GitHub token on the VM. User-data installs the
toolchain only. `.env` is copied over SSH, mode 0600, after a firewall allows
TCP 22 from the operator's public IPv4 `/32`. A missing public IP fails before
any machine is created. `cloud destroy <run-id>` deletes that run's droplets,
firewall, and tag. Results are written under `results/cloud/<run-id>/` and
merged with the normal report writer. SIGINT cancels the fleet and deletes its
machines; SIGTERM detaches and preserves them for `cloud fetch` recovery.
A second signal exits immediately, and `cloud destroy` is the explicit cleanup
backstop. Normal completion removes the fleet's resources only once every
possibly started worker has finished and its results were fetched. Failed
collection or an uncertain worker status preserves the run for recovery;
explicit SIGINT cancellation still removes it. Launch attempts are journaled
before the remote start command, so a lost SSH acknowledgment cannot cause a
running measurement to be deleted.

`--judge cloud` (the default) grades on the VM. `--judge local` starts that VM
with `metabench run --skip-judge` and grades the fetched repeats in Docker on
this machine. `metabench grade [results-dir]` grades those saved repeats again
when local grading did not finish. `run --skip-judge` cannot be combined with
`--verify-judge`. Harness files are `<repeat>/output/`. The judge workspace is
`<repeat>/judge/`, next to `judge.json`. Machine size stays on `resources.class`.

`cloud run --bench-repo <path>` rsyncs a second checkout to
`/var/metabench/bench` (skipping build output and artifact stores) and starts
the benchmark run from there (env file still read from the app checkout via
`METABENCH_ENV_FILE`), so discovery matches a local run in that repo: its
`benchmarks/` plus harness profiles in its `.metabench/harnesses/`. Do not use
`METABENCH_HOME` for this — a configured home looks for `<home>/harnesses/` and
never reads the repo's `.metabench/`. With a bench repo, the metabench checkout's own `benchmarks/` and
`docs/` are not synced (discovery comes from the bench repo). Extra
root-anchored rsync excludes for the bench repo go through repeatable
`--bench-exclude <pattern>`; never exclude a cache that pins a sha256 the
upstream may have moved on from. `--bench-setup <cmd>` runs a shell command inside the unit
between the toolchain build and the benchmark run — e.g. building a base image
the task Dockerfile is `FROM`.

If the coordinator dies, the fleet keeps going: the on-VM `metabench run`
enforces the stage timeouts itself, results stay under
`/var/metabench/results`, and machines idle until destroyed. `cloud list`
shows every metabench machine grouped by run; `cloud list <run-id>` also
probes each machine's unit state over SSH. `cloud fetch <run-id>` reattaches:
it discovers the run's machines by tag (fleet.json only supplies display
names), polls still-running units with `--wait <minutes>`, rsyncs finished
shards (idempotent — re-fetching is safe), grades locally with `--judge
local`, and with `--destroy` deletes the run's resources once nothing is
running. Fetch automatically authorizes this machine's current public IPv4 /32
in the run's SSH firewall, retaining existing rules and avoiding duplicates;
`--no-allow-my-ip` opts out. Live SSH connection failures also refresh that
address before retrying. Result downloads are compressed and preserve partial
files across bounded retries. A failed download is recorded as an unknown
shard and prevents destruction. The worker writes its
exit code to `/var/metabench/results/.exit-code` because `systemd-run
--collect` unloads finished units, making them indistinguishable from
never-started ones; fetch uses the marker as the completion signal.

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
- `claude-code` builds an isolated `CLAUDE_CONFIG_DIR`, using explicit auth env
  first and otherwise copying only a standard file-backed Claude credential. The
  built-in profile selects `claude-fable-5-1` at max effort.
- `codex` builds an isolated `CODEX_HOME`, prefers standard
  `CODEX_HOME`/`~/.codex/auth.json` (ChatGPT plan / file-backed login) and only
  falls back to `OPENAI_API_KEY` / `CODEX_ACCESS_TOKEN` via `codex login` when no
  file-backed login is present, then runs `codex exec`. The built-in profile
  selects `gpt-6-astra` at ultra reasoning effort.
- `grok` installs the native xAI Grok CLI (pinned binary from `x.ai/cli`, not
  npm), creates an isolated `GROK_HOME`, prefers standard `~/.grok/auth.json`
  (subscription/OIDC login) and only falls back to `XAI_API_KEY` when no
  file-backed login is present, then runs headless
  `grok -p … --output-format streaming-json --always-approve`. The built-in
  profile selects `grok-4.6` at high reasoning effort. Token and USD usage come
  from the stream `end` event; incomplete/partial cost is reported unavailable.
- `cursor` is a shipped custom bundle (`harnesses/cursor`). It installs the
  pinned Cursor Agent CLI, runs it headless (`-p --force --trust`, sandbox
  disabled) through `harnesses/cursor/run.mjs`, and defaults to `grok-4.7-xhigh`.
  Auth is `CURSOR_API_KEY` (a dashboard API key); a host browser login is not
  copied into the container. The wrapper prints the assistant's final text so
  the completion contract parses, and writes token usage to `$METABENCH_RUN`.
  Cursor reports no dollar figure, so cost stays unavailable. Override the
  model with `--model` (forwarded as `METABENCH_HARNESS_MODEL`).
- `deepseek` is a shipped custom bundle (`harnesses/deepseek`) for DeepSeek's
  own `dsh` CLI (`@deepseek-ai/dsh`, pinned developer preview). It runs the
  headless JSON profile in an isolated `DSH_HOME`, defaults to
  `openrouter/deepseek/deepseek-v4.1-flash` at max effort, and authenticates with
  `OPENROUTER_API_KEY`. The wrapper prints the final assistant text for the
  completion contract and writes journal usage for parent/subagent calls and
  retries to `$METABENCH_RUN`. The CLI does not report raw USD cost;
  complete token capture enables comparable cost from the versioned DeepSeek
  off-peak reference prices, separately from the actual OpenRouter bill.
  `--model` selects another OpenRouter model while retaining max effort;
  this bundle does not forward `DEEPSEEK_API_KEY`.
- `kimicode` installs `@moonshot-ai/kimi-code` 2.1.1 plus `ripgrep`, requires
  Node 22.19+, creates an isolated `KIMI_CODE_HOME`, and runs the configured
  `KIMI_MODEL_*` API model through Kimi's in-memory env alias at maximum
  thinking. Subscription/OAuth credentials and `api.kimi.com` are rejected
  because Kimi subscriptions prohibit non-interactive batch use; configure an
  automation-permitted API or local deployment instead. An HTTP 520 or 524
  (`provider.api_error`) resumes the same session with `--continue` after a
  backoff until the call succeeds or the agent deadline is reached. Quota and
  other provider errors still stop the run. Its runtime allowlist is
  derived from the harness profile's `baseUrl`/`providerType`, with caller
  `KIMI_MODEL_*` values taking precedence. The built-in profile selects K3 at
  `https://api.moonshot.cn/v1` through the OpenAI-compatible provider. The
  internal usage journal supplies tokens; absent machine-readable pricing is
  reported as unavailable, not zero.
- `musecode` installs Meta's native Muse Code CLI (`muse`; a pinned Linux binary
  from Meta's release manifest, sha256-verified, not npm), creates isolated
  `XDG_CONFIG_HOME`/`XDG_DATA_HOME` homes, prefers a file-backed Muse
  `auth.json` (`METABENCH_MUSECODE_HOME` or `~/.config/muse`) and only falls back
  to `META_API_KEY` when none is present, then runs headless
  `muse exec --json --yolo --session-id <uuid> --model … -- <prompt>`. `--yolo`
  disables approvals and Muse's own bubblewrap sandbox; the container is the
  sandbox. The built-in profile selects `muse-wonder-1.0` at high reasoning
  effort (`--effort`; the Meta provider rejects `none`) with
  `--contributor-mode off` to retain the requested checkpoint. The `--json` stream has
  no usage, so tokens are summed from `model_completed` records in the run's
  session logs, including available subagent and reminder-agent logs. The pinned
  CLI omits some skill-reminder logs: captured counts are retained, but those
  runs are marked `usage_complete: false` and excluded from comparable token
  and cost statistics. Muse's `input_tokens` include cached tokens, so
  `tokens_in` subtracts cache reads. Muse records no USD; with complete capture,
  reports price tokens from Meta's published rates, and the
  subscription-only `muse-wonder-full-1.0` is priced at Muse Wonder's API rates as an
  API-equivalent estimate. That model needs the
  subscription-bound key a Linux `muse login` stores in `auth.json` (via
  `METABENCH_MUSECODE_HOME` or as `META_API_KEY`); a macOS login's `auth.json` is a
  Keychain stub without a credential and is ignored.
- `antigravity` installs Google's native Antigravity CLI (`agy`; a pinned Linux
  tarball verified against an in-code sha512, or Google's update manifest for
  other versions, not npm), runs it with `HOME` set to a disposable run home and
  `AGY_CLI_DISABLE_AUTO_UPDATE=true`, then runs headless
  `agy -p <prompt> --output-format stream-json --dangerously-skip-permissions
  --disable-slash-commands --model … --log-file <home>/agy.log`. Its only
  credential is `.gemini/antigravity-cli/antigravity-oauth-token`, which agy
  rewrites on refresh: `METABENCH_ANTIGRAVITY_OAUTH_TOKEN` (the file's JSON,
  needed for cloud workers that receive only the env file) wins, else the file
  from `METABENCH_ANTIGRAVITY_HOME` or `~/.gemini/antigravity-cli`. The variable
  is registered for redaction and never forwarded. `agy.log` names the account,
  so it stays in the run home. The built-in profile selects `gemini-4-argon` at
  high effort (`--effort`; Argon accepts low, medium and high). Tokens come from
  the stream's `result` usage (`input_tokens` excludes cache reads,
  `output_tokens` includes thinking); a run cut short sums finished
  `agent_response` steps and is marked `usage_complete: false`. `--print-timeout`
  is never passed: on expiry agy reports SUCCESS with zero usage. Login, quota
  and `AGY_ERROR` API failures are surfaced in the claim errors. agy records no
  USD; Argon subscription runs are priced at Google's API rate as an
  API-equivalent estimate.
- `opencode` installs `@opencode/cli` 2.0.32, builds isolated config/data homes,
  using provider env first and otherwise copying the standard XDG
  `opencode/auth.json`, then runs `opencode run --standalone --auto`. The working
  directory is already the workspace, so v2's removed `--dir` flag is not passed.
  The CLI calls its private loopback server, so the container sets
  `NO_PROXY=localhost,127.0.0.1,::1,0.0.0.0`. The agent network stays internal,
  and every other host still goes through the egress proxy. OpenCode 2 fetches
  its model catalog from `models.opencode.ai` at startup, and that host is on
  the built-in allowlist.
  The built-in profile routes through OpenRouter (`OPENROUTER_API_KEY`) and pins
  `openrouter/moonshotai/kimi-k3`. Selecting
  `--model openrouter/deepseek/deepseek-v4.1-flash` uses the shipped DeepSeek
  Flash V4.1 configuration at max reasoning effort through OpenCode.
- `custom` is a self-contained harness that ships its own `Dockerfile`: Metabench
  composes the agent image `FROM ${BASE_IMAGE}` off that Dockerfile and runs the
  profile's root `command` (prompt piped to stdin, or substituted for a
  `{{PROMPT}}` token). The profile model is exported as `METABENCH_HARNESS_MODEL`
  so a wrapper can honor `--model`. The CLI must print the completion JSON to stdout. Token/USD
  usage is not machine-readable across arbitrary CLIs, so custom harnesses have a
  usage API instead: Metabench exports `$METABENCH_RUN` (a reserved `run.json`
  path under the agent workspace) and a script in the harness image may write
  canonical flat `tokens_in`, `tokens_out`, and cache-token fields, plus an
  optional `cost_usd` and an optional `models` breakdown using the same names.
  Set optional `usage_complete: false` when capture is partial: counters remain
  diagnostic, token/model/derived-cost stats exclude that repeat. Raw USD
  availability depends independently on whether `cost_usd` was reported.
  Omit `cost_usd` when the CLI has no machine-readable dollar figure: the run
  then records the dollar cost as unavailable, not zero. Metabench validates
  that payload with `RunMetricsSchema` and removes the reserved file before
  diffing or grading. Metabench also exports `$METABENCH_SESSIONS_DIR`
  (`.metabench/sessions` under the workspace) so a custom wrapper (such as
  `deepseek` or `cursor`) can stage raw session journals for redacted archiving
  into `<repeat>/sessions/` before that directory is removed. Without a usage
  file, cost is wall-clock only. Custom harnesses are
  hand-authored bundles (a `harnesses/<name>/` dir with `harness.json` +
  `Dockerfile`), not scaffolded by `harness create`. A custom manifest can name an
  `envFile`; its values plus declared `authEnv` overrides are forwarded through a
  temporary mode-0600 env file. `harness validate` checks the Dockerfile and env
  file exist and that the Dockerfile builds `FROM ${BASE_IMAGE}`; validating a
  custom harness by name additionally builds the composed image and runs the harness
  once with a hello prompt (no benchmark) to confirm it launches (Docker + harness auth required),
  while `harness validate` with no name stays a fast static sweep. Author one with
  the bundled `create-custom-harness` skill (`metabench harness install-skill`).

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
