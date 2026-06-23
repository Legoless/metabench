> Maintenance note: `AGENTS.md` and `CLAUDE.md` must stay 1:1 copies of each other. When editing either file, update the other with the exact same change.

# metabench — agent guidance

Benchmark framework for AI agent harnesses and models. Runs a harness against a coding task, captures cost (wall-clock, tokens, dollars), then independently validates correctness (parity fixtures) and performance (vs reference impl).

## Layout

- `src/` — TypeScript source. Compiled to `dist/` via `npm run build`.
  - `cli.ts` — commander entry, `metabench run|list|report`
  - `runner/orchestrator.ts` — the pipeline
  - `runner/stage.ts` — pure, side-effect-free stage planning (mounts, env,
    isolation profiles) + shell-contract enforcement (`StageError`, per-stage
    timeouts)
  - `adapters/` — pluggable harness adapters (interface in `types.ts`)
  - `benchmarks/` — manifest schema + discovery
  - `results/` — result schemas, writers, aggregation
  - `util/` — exec, env, fs helpers
- `benchmarks/` — pluggable benchmark folders. **Not import paths** — invoked via shell contract only.
- `results/` — per-run output, gitignored.
- `bin/metabench.js` — thin shim that loads `dist/cli.js`.
- `skills/` — resharable Claude Code authoring skills (`create-benchmark`,
  `create-harness-config`) that scaffold a new benchmark or harness config from the
  contracts below, plus `install.sh` (`npm run skills:install -- --project|--agents|
  --dest DIR`, default `~/.claude/skills`). Distinct from harness skills (loaded
  *into* a harness). `.claude/skills/` is a gitignored install target.

## Auth & config via `.env`

On startup `main()` loads a local `.env` (`src/util/dotenv.ts`) into
`process.env` — from the cwd, or `METABENCH_ENV_FILE` for a custom path — so
harness **auth** (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`,
`CLAUDE_CODE_OAUTH_TOKEN`, `CODEX_ACCESS_TOKEN`, …) and any `METABENCH_*` config
need not be exported by hand. Precedence is the dotenv standard: **a
shell-exported var wins; `.env` only fills in what is unset** (so CI can
override). A missing file is a no-op; loaded key *names* (never values) are
logged to stderr. `.env` is gitignored; `.env.example` documents the keys.

## Shell contracts

Test and perf scripts under each benchmark write JSON to `$METABENCH_OUT`. Exit
code 0 = ran cleanly; non-zero or a timeout = contract violation, **enforced**
(`StageError` in `src/runner/stage.ts`). Stages that run the agent's code fail
as agent failures (`exit_reason` "agent_error"): respond/legacy test score
correctness zero (`skipped_reason` on the test JSON); agent perf scores 0 H/s
(`perf-error.txt`) with correctness untouched. Judge or oracle failing is an
**infra error**: the repeat records `exit_reason` "infra_error" (message in
`error.json`, its workspace preserved at `<repeatDir>/workspace`) and the run
continues — `summary.json` is still written (infra repeats are excluded from
its stat blocks; see `scored_repeats`), and the CLI exits 1 only when every
repeat infra-failed. Reference perf runs once **before** the repeats, so its
failure aborts the run with no `summary.json`.

- Test JSON: `{passed, failed, total, failures: [{name, expected, actual}], duration_seconds, completion?, score?, score_label?}`
- Perf JSON: `{hashes_per_second, wall_clock_seconds, threads, duration_seconds, samples?: number[]}`

By default these scripts run **inside a per-benchmark Docker container** built
from the benchmark's `Dockerfile` — use **any** base image (`swift:6.1-jammy`
for Swift, `node:22-slim`, `ruby:3.3-slim`, `python:3.12-slim`, …). The image is
chosen by a `docker` block on the manifest **or per-track**
(`track.docker ?? manifest.docker ?? default Dockerfile`), so one benchmark can
run different tracks on different toolchains. The workspace is mounted at
`/workspace`, the benchmark dir at `/benchmark`, the suite `_shared/` at
`/_shared`, and `$METABENCH_OUT` under `/out`. The contract itself is unchanged.
Per-stage timeouts default in
`src/runner/stage.ts` (`STAGE_TIMEOUTS_MS`); a track can override any via the
optional `timeouts_seconds` manifest field. Timed-out containers are reaped
(`docker rm -f` on the run's unique `--name`). Results carry provenance:
`execution` (`docker_enabled`, `isolated`, image refs/ids),
`benchmark.content_sha`, `metabench.commit`; `run_cost.wall_clock_seconds` is
orchestrator-measured around `adapter.run`, while token/cost figures remain
`usage_source: "harness_reported"`. `--no-docker` (or
`"docker": {"enabled": false}` in a manifest) runs on the host, prints a loud
warning, and is flagged in results (`execution.docker_enabled=false`). The
reference-perf cache key uses the container image identity in docker mode instead
of the host fingerprint. Mining references additionally need MiningKit on the
host — set `METABENCH_MININGKIT_PATH` (no default is baked in); in docker mode it
is mounted read-only at `/miningkit`.

`benchmarks/examples/` (`sha256-node`, `sha256-ruby`, `sha256-python`) are
minimal templates for non-Swift benchmarks: each brings its own image and the
agent's `build.sh` just emits an executable `solve` (a shebang wrapper for
interpreted languages) — the same `build.sh → solve` contract the Swift/C++
benchmarks use.

## Isolation (anti-cheat)

The agent's code must never run in a context that holds the answers. Docker
benchmarks split correctness into two steps so a `solve` cannot read or proxy the
reference or the fixtures:

- **respond** (`respond_command`) — runs the agent's code in a sandbox: the
  workspace and an **inputs-only** fixtures view (`$METABENCH_INPUTS`, every
  `expected_*` stripped) are mounted, but `/_shared` is **not**,
  `/benchmark/reference` is masked empty, and the container gets `--network=none`.
  It writes raw outputs to `$METABENCH_OUT`.
- **judge** (`judge_command`) — a trusted step with the fixtures (`/_shared`) and
  the respond outputs (`$METABENCH_RESPONSES`) but **no workspace**, also under
  `--network=none` (so is the oracle stage); it compares byte-for-byte and writes
  the test-result JSON.

Agent perf runs in the same sandbox; the **reference** perf runs in a separate
image where the agent's code never executes. If a benchmark bakes a reference into
its `Dockerfile`, make it multi-stage and set `docker.target` (agent stage, no
reference) + `docker.reference_target` (reference stage) — see
`mining/randomx-open`. A legacy single `test_command` is still supported but runs
the agent's code alongside the answers, so only use it where no answer is present.
`--no-docker` does **not** sandbox — the guarantee is docker-only.

The **harness phase** is a separate trust boundary: the harness/agent itself runs
unsandboxed on the host. Mitigations: `benchmarkDir` is passed only to trusted
adapters (`echo`; `claude-code` never receives it), and a tamper check
fingerprints the benchmark dir + suite `_shared/` around `adapter.run` — a
mismatch skips grading (scored zero, `exit_reason` "agent_error",
`execution.benchmark_fingerprint_ok=false`). Remaining gap: a host-run agent that
finds the repo path can still **read** the answers; running the harness in a
container is the eventual fix.

An **optional** `reference.oracle_command` turns the trusted reference into the
oracle. When set, the judge no longer compares against committed `expected_hex`;
instead the reference `MetabenchHarness` runs in the reference image (agent code
absent) over **SEEDED, per-run-random** inputs — the curated edge vectors are
preserved and fuzz vectors of varied lengths are appended, all derived from a
per-repeat seed — to produce `truth.json`, which the judge compares against the
agent's outputs by position. This defeats hardcoded constants, precomputed
input→output lookup tables, and memorized canonical vectors, since the agent
cannot predict the inputs. `METABENCH_FUZZ_VECTORS` (default 16) controls the
fuzz count per group, and the seed + `inputs_sha256` are recorded per repeat in
`inputs-seed.json`. Tracks without `oracle_command` keep the byte-for-byte
fixtures-compare path unchanged.

`mining/randomx` uses the MiningKit Swift reference as its oracle, while
`coingen/cn0`+`coingen/cn1` also use `reference.oracle_command` with the canonical
C++ Monero CryptoNight prebaked at `/opt/cnref` (build-self-verified against the
XMRig cn/0+cn/1 vectors, so no MiningKit is needed) as the oracle, graded by
`(algorithm, name)`. `mining/randomx-open` likewise sets `oracle_command`, reusing
its frozen `respond.py` driver against the canonical tevador/RandomX C++ responder
prebaked at `/opt/rxref/rx_ref_solve`.

New benchmarks should use `respond_command` + `judge_command`. **Every** benchmark
now follows this model — `examples/*`, `mining/randomx-open`, `mining/randomx`,
`coingen/cn0`+`coingen/cn1`, and `saystack/pluralize` — so **nothing runs on the
host**: the agent's code always executes in a sandboxed container with no
reference and no answer key.

### Workspace from a git repo (history erased)

A track may source the agent's starting workspace from a **git repo** instead of
(or layered under) a static `workspace_template`, via an optional `workspace_repo`
block (`src/runner/repo.ts`, schema in `src/benchmarks/manifest.ts`):

```jsonc
"workspace_repo": {
  "source": "https://github.com/acme/widget.git", // URL or local path
  "ref": "v1.4.0",        // branch/tag/commit; pin one for reproducibility
  "history": "strip"      // "strip" (default) | "squash" | "keep"
}
```

The runner materializes the repo **once per run on the host** (`materializeRepo`
in the orchestrator, before any repeat): clone → checkout `ref` (detached) →
**erase history** per policy. Each repeat then gets an independent copy
(`provisionWorkspace` copies the materialized checkout, then overlays
`workspace_template` on top — **template files win on conflict**, so a benchmark
can drop a failing test or task files over a real codebase). When `workspace_repo`
is set, `workspace_template` becomes optional; at least one must be present.

- `history`:
  - **strip** (default) — remove `.git` entirely; the agent gets files only.
    Strongest anti-cheat: no `git log`/`git show`, no refs, no remotes to mine.
  - **squash** — re-init a fresh single-commit repo (git stays usable for agents
    that rely on it; prior commits/remotes/tags are gone).
  - **keep** — leave full history (escape hatch). Defeats the anti-cheat
    guarantee, so the orchestrator **warns loudly** and results are flagged
    `execution.workspace_repo.history="keep"`.
- `source` is **remote** when it looks like a URL or `git@host:path`; otherwise
  it is a local path (relative resolves against the benchmark dir). Local **bare
  mirrors** matter for true hermeticity — see the gap below.
- Provenance: the resolved commit (captured **before** history is erased) plus
  the policy land in `execution.workspace_repo` (`source`, `ref`,
  `resolved_commit`, `history`, `remote`). Diffing/fingerprinting still ignore
  `.git`, so a preserved repo never pollutes `workspace-diff.json`.
- **Known gap:** the harness/agent phase runs on the host *with network*, so a
  public `source` URL could be re-cloned to recover the history `strip`/`squash`
  removed. For repos whose upstream history contains the answer, clone from a
  **local mirror** (no upstream to re-fetch) with a **pinned `ref`** and
  `history: strip`, or grade via `reference.oracle_command` so committed answers
  are never the source of truth.

`saystack/pluralize` is the worked `workspace_repo` example: it clones
`github.com/Legoless/Saystack` (`history: strip`) and tasks the agent with making
one Foundation-only function (`Pluralize.apply`) faster without changing its
output. The grader extracts only that file, builds it on Linux against a fixed
driver, grades **parity** against the unmodified baseline via
`reference.oracle_command` (seeded curated + fuzz words, so a hardcoded lookup
fails), and measures **throughput** vs the same baseline (Swift-vs-Swift). It
needs no MiningKit and no SwiftPM deps.

```
npm install
npm run build
./bin/metabench run --harness echo --benchmark coingen/cn1
```

## Agent-phase network control (`network`)

A benchmark can control what the **agent/harness** may reach while it solves —
distinct from the grading stages, which enforce their own `--network=none`. Set an
optional `network` block on a benchmark **or per-track** (resolved
`track.network ?? manifest.network`, schema in `src/benchmarks/manifest.ts`,
`resolveNetworkPolicy`):

```jsonc
"network": { "mode": "model-apis", "allow": ["internal.host"], "deny": ["claude.ai"] }
```

- **`open`** (default) — current behavior: the agent runs as a host subprocess
  with full, unrestricted network. `execution.network.enforcement="host"`,
  `enforced=false`. Backward compatible: every manifest with no `network` block
  resolves to `open`, so nothing changes.
- **`model-apis`** — **airtight**: the agent CLI runs INSIDE a container attached
  to an `--internal` Docker network whose only egress is an allowlisting proxy.
  Raw sockets / unset-env / hard-coded IPs cannot escape (kernel/route enforced,
  not a cooperative env-proxy). The allowlist is **permissive**: model/auth API
  hosts **plus** package registries (npm/PyPI/crates/SwiftPM-GitHub/…) so a task's
  build deps still resolve (the grading sandbox is `--network=none`, so deps must
  be fetched in this phase). `allow` adds hosts (exact or `*.example.com`); `deny`
  subtracts.
- **`none`** — the same airtight container with an EMPTY allowlist (no egress).
  Blocks the model API too, so it is for offline / local-model harnesses only.

`network.sandbox: true` is an **orthogonal** axis: run the agent CLI in a container
with only `/workspace` mounted (so it cannot read `/benchmark`'s reference or the
fixtures — closing the "host-run agent can read the answers" gap) **independent of
egress**. A restricted `mode` containerizes already; set `sandbox` with mode `open`
for filesystem isolation while keeping full internet. Both require docker;
`execution.harness_sandboxed` records whether the agent ran containerized.

How the airtight path works (`src/runner/docker-network.ts`,
`src/runner/proxy-source.ts`, `src/adapters/launch.ts`,
`src/adapters/harness-images.ts`):

- Per run, the orchestrator creates an `--internal` network plus a **dual-homed**
  proxy container (`node:22-slim` running an embedded, dependency-free
  CONNECT-allowlist proxy — no proxy image build). The agent container attaches to
  ONLY the internal network, so its sole route out is the proxy. The proxy
  validates and dials the SAME canonicalized host (parser-differential hardened:
  label-wise wildcards, rejects userinfo / control chars / IP literals / unbracketed
  IPv6), default-denies, and writes an ALLOW/DENY **audit log** to the run dir
  (`proxy.log`; `execution.network.proxy_denied` counts the DENY lines).
- Each harness CLI runs in a per-harness Linux image (built from an embedded
  Dockerfile, or override with `METABENCH_{CLAUDE,CODEX,OPENCODE}_HARNESS_IMAGE`);
  the workspace + the host-built config dir are mounted, auth is passed via `-e`
  (never baked), and `HTTP(S)_PROXY`/`NODE_USE_ENV_PROXY=1` point at the proxy. The
  same streaming launch (`launchHarness`) keeps each adapter's usage parsing +
  budget kills unchanged; only the process boundary moves from host to `docker run`.
- A restricted mode REQUIRES docker — `--no-docker` or `docker.enabled=false` with a
  restricted `network` **errors before the loop** rather than silently downgrading
  to the unsandboxed host path (which would make `enforced` a lie). For codex the
  proxy host follows the auth mode (`OPENAI_API_KEY`→`api.openai.com` vs
  `CODEX_ACCESS_TOKEN`→`chatgpt.com`); the permissive baseline covers both.
- **Provenance is honest**: `execution.network` records the ENFORCED reality
  (`mode`, `enforcement`, `enforced`, `allow`, `proxy_denied`, harness `image_ref`/
  `image_id`), never mere intent.

Scope/limits: v1 containerizes the **bare** harnesses; plugin/MCP-augmented runs in
a container (e.g. ruflo's native MCP deps) are a follow-up (the config dir is
already mountable; only native deps in the slim image are open). **Residual gap:**
Docker's embedded DNS forwards unknown names upstream, a low-bandwidth DNS-exfil
channel the TCP allowlist can't see — set `METABENCH_NETWORK_DNS=0.0.0.0` to
black-hole the agent container's resolver (the proxy does its own resolution, so
allowlisted egress still works). Override the proxy base image with
`METABENCH_PROXY_IMAGE`.

## Benchmark consistency (measurement)

Cost and performance are made comparable across harnesses and runs:

- **Perf is multi-sampled + CPU-pinnable.** Each perf stage (agent AND reference)
  runs `METABENCH_PERF_SAMPLES` times (default 3); the **median** H/s is scored,
  every sample is recorded (`performance.agent.samples`), and high run-to-run
  variance flags `performance.agent.unreliable` (`cv > METABENCH_PERF_CV_THRESHOLD`,
  default 0.1) — a strong signal of CPU contention / thermal throttling (common on
  macOS Docker Desktop). Pin cores with `METABENCH_PERF_CPUSET` (`--cpuset-cpus`,
  recorded in `performance.cpuset`) and optionally discard `METABENCH_PERF_WARMUP`
  measurements. `throughput_ratio` stays the primary metric (host-relative). The
  reference-perf cache (`reference.cached`/`measured_at`) is kept; `--rebench-reference`
  forces a fresh, same-conditions measurement.
- **Cost is computed independently.** `run_cost.computed_cost_usd` = tokens × a
  versioned price table (`src/results/pricing.ts`, web-verified `BUILTIN_AS_OF`),
  consistent across harnesses (codex reports `$0`, others differ). Override prices
  per run with `METABENCH_PRICES_FILE` (a JSON `{as_of, prices:[{match,input,output,
  cacheRead?,cacheWrite?}]}` whose rules win over the built-ins). The harness-reported
  `cost_usd` is kept alongside; the report and the `computed_cost_usd` summary prefer
  the computed figure.
- **Pin what drifts.** The harness CLI version and base image are build-args
  (`METABENCH_{CLAUDE,CODEX,OPENCODE}_HARNESS_VERSION`, `METABENCH_HARNESS_BASE_IMAGE`),
  and the resolved CLI version lands in `harness.version`. The **model is optional**:
  select one (`--model` / `METABENCH_{CLAUDE,CODEX,OPENCODE}_MODEL` / a registered
  variant) or leave it to the harness's own default. claude-code and opencode report
  their model in the stream either way, so it is recorded in both cases; **codex
  emits no model in its `exec` stream** (the session is sqlite), so a codex run
  records the model only when you select one — with the default, `harness.model` is
  `<unknown>` and `computed_cost_usd` is absent (cost falls back to the
  harness-reported figure; the report's ⚠ lint flags it). Pin the model when you
  need cross-run cost/identity; otherwise the default just works. But pinning an
  id the CLI does **not** recognize is worse than the default: codex falls back to
  default metadata and may under-perform or **spuriously decline** ("beyond what I
  can produce within this session") — so the codex adapter **warns on stderr and
  sets `harness.model_unrecognized: true`** when it sees the fallback notice.
  Verify a pinned codex id is recognized (e.g. `gpt-5.5`); `gpt-5-codex` is retired.
- **Robust stats + a comparability lint.** Every `StatBlock` carries
  `median`/`mad`/`cv` beside `mean`/`stddev` (robust for small, stochastic N);
  `performance.agent_unreliable_count` counts noisy repeats. `metabench report`
  emits a per-task **⚠ Comparability** note when rows mix `content_sha`, host CPU,
  docker/host/isolation mode, or network policy — i.e. when they are not
  apples-to-apples — and flags noisy-perf rows.

## Harness plugins & skills (`claude-code-ruflo`)

The `claude-code` adapter can run the agent with Claude Code **plugins**, **MCP
servers**, and **skills** loaded. A plugin set is exposed as its **own named
harness** so reports compare it against bare `claude-code` — `claude-code-ruflo`
is the worked example (ruvnet/ruflo: commands/agents/skills + its MCP server):

```
# augmented harnesses need an explicit token (they never read ~/.claude):
export ANTHROPIC_API_KEY=...        # or: CLAUDE_CODE_OAUTH_TOKEN=$(claude setup-token)
./bin/metabench run --harness claude-code-ruflo --benchmark coingen/cn1
# add skills to ANY claude-code harness (':'-separated SKILL.md dirs):
METABENCH_CLAUDE_SKILLS=/path/to/skill-a:/path/to/skill-b \
  ./bin/metabench run --harness claude-code --benchmark coingen/cn1
```

How it works (`src/adapters/claude-code.ts` + `claude-code-plugins.ts`):

- **Self-contained config, isolated.** Before the repeats, `describe()` (called
  once, **outside** the orchestrator's timed `adapter.run` window, so install
  time is never charged to a repeat's cost) builds a **dedicated
  `CLAUDE_CONFIG_DIR` entirely from the harness spec** — it never reads, copies,
  or seeds anything from the local `~/.claude`. Plugins install via
  `claude plugin marketplace add … --scope user` + `plugin install …@… --scope
  user`; MCP via `claude mcp add … --scope user`. User scope means they load and
  are trusted automatically under `claude -p` (no interactive `/plugin`, no
  `.mcp.json` pending-approval gate). Because the dir *is* the config, the
  operator's personal plugins/settings/MCP and their claude.ai account
  integrations never enter the run. The temp dir is removed on exit (set
  `METABENCH_CLAUDE_CONFIG_DIR` to reuse a fixed dir across runs). A minimal
  `.claude.json` (`hasCompletedOnboarding`) is written so headless `-p` never
  hits the first-run wizard.
- **Skills** need no install command: each configured `SKILL.md` directory is
  copied into `<configDir>/skills/<name>/` (validated to contain a `SKILL.md`),
  where personal-scope skills auto-load and resolve as `/<name>` under `claude -p`.
  Configure them per-harness in a `ClaudeCodePluginSpec.skills` entry, or for any
  `claude-code` run via the `METABENCH_CLAUDE_SKILLS` env var (a `:`-separated
  list of skill directories). The run transcript's `system/init` event lists the
  loaded slash commands if you want to confirm a skill registered.
- **Auth (explicit env only).** Since the config dir never reads `~/.claude`,
  identity must come from the environment — `ANTHROPIC_API_KEY`,
  `CLAUDE_CODE_OAUTH_TOKEN` (mint once with `claude setup-token`),
  `ANTHROPIC_AUTH_TOKEN`, or a Bedrock/Vertex opt-in. If none is set, `describe()`
  aborts with a clear error **before** any install. No credential is ever copied
  from the host keychain or config, so a run is reproducible and tied to the
  token you provide, not to whoever is logged in locally.
- **Provenance.** The resolved plugin set (ids + versions from
  `claude plugin list --json`), marketplaces, MCP server names, the loaded skills
  (name + resolved source), and the config dir are recorded under
  `result.harness.plugins`, so an augmented run is distinguishable and the
  versions it ran are pinned in the result.
- **Pinning / overrides.** Defaults follow ruflo's documented install and are
  overridable via env for reproducibility: `METABENCH_RUFLO_MARKETPLACE`
  (`ruvnet/ruflo`), `METABENCH_RUFLO_PLUGIN` (`ruflo-core@ruflo`),
  `METABENCH_RUFLO_MCP_COMMAND`/`METABENCH_RUFLO_MCP_ARGS`
  (`npx` / `ruflo@latest mcp start`), and
  `METABENCH_CLAUDE_PLUGIN_SETUP_TIMEOUT_MS` (default 300s, for the clone/npx
  fetch). Register more variants in `src/adapters/registry.ts` with a different
  `ClaudeCodePluginSpec`.
- **Known limits.** The harness phase still runs unsandboxed on the host (same
  trust boundary as the bare `claude-code` adapter — this does not weaken the
  grading-phase sandbox). `ruflo@latest` / marketplace HEAD are not pinned by
  default; the recorded provenance captures the resolved versions, and the env
  overrides above let you pin them. (The bare `claude-code` harness, with no
  plugin/skill/MCP spec, still runs against the operator's default `~/.claude` —
  only the augmented harness gets the self-contained config dir.)

## Codex harness (`codex`)

The `codex` harness drives the OpenAI Codex CLI via `codex exec` (CLI only). It
follows the same model as claude-code — an isolated, **spec-built config that
never reads the host `~/.codex`**, with explicit env auth — over Codex's
surfaces (`src/adapters/codex.ts` + `codex-config.ts`):

```
export OPENAI_API_KEY=...        # or: CODEX_ACCESS_TOKEN=... (ChatGPT plan)
./bin/metabench run --harness codex --benchmark coingen/cn1
# add skills/plugins to a codex run (':'-separated):
METABENCH_CODEX_SKILLS=/path/to/skill ./bin/metabench run --harness codex --benchmark coingen/cn1
```

- **Plugins / MCP / skills / config, isolated.** `describe()` (once, **outside**
  the timed `adapter.run` window) builds a dedicated `CODEX_HOME` from the spec:
  `codex plugin marketplace add <src>` + `codex plugin add <plugin>@<marketplace>`
  (plugins), `codex mcp add <name> (--url … | -- <cmd…>)` (MCP into config.toml),
  `SKILL.md` dirs copied into `<CODEX_HOME>/skills/<name>/` (skills), and
  `-c key=value` TOML overrides applied to `codex exec` (config, e.g.
  `model_reasoning_effort`). The temp home is removed on exit
  (`METABENCH_CODEX_HOME` reuses a fixed one).
- **Auth (explicit env only).** `codex exec` authenticates from
  `CODEX_HOME/auth.json`, so setup seeds it via `codex login` reading a token
  from the env — `OPENAI_API_KEY` (`--with-api-key`) or `CODEX_ACCESS_TOKEN`
  (`--with-access-token`). The host `~/.codex/auth.json` is never read; `describe()`
  aborts with a clear error before any install if neither is set. The isolated
  home is built for **every** codex run — bare or augmented, host or
  containerized — so a bare host run never silently falls back to the operator's
  `~/.codex` (a host login of the wrong auth mode would otherwise reject an
  API-only model like `gpt-5-codex`).
- **Run.** `codex exec --json --color never --skip-git-repo-check
  --dangerously-bypass-approvals-and-sandbox -C <workspace>
  --output-last-message <file>` with the prompt on stdin. Tokens come from the
  single `turn.completed` `usage` codex emits per exec — which aggregates every
  internal tool/model step (`input_tokens` / `cached_input_tokens` /
  `output_tokens` / `reasoning_output_tokens`), taken as the run totals. Codex
  reports no dollar figure, so `run_cost.cost_usd` is 0 and consumers use the
  token counts (reasoning tokens recorded under `extra`). The final message is read from
  `--output-last-message`; provenance (installed plugins+versions, marketplaces,
  MCP names, skills, config, `CODEX_HOME`) lands in `result.harness.plugins`.
- **Env config (bare harness).** `METABENCH_CODEX_SKILLS` /
  `METABENCH_CODEX_PLUGINS` / `METABENCH_CODEX_MARKETPLACES` (`:`-separated) add
  extensions to any `codex` run; `METABENCH_CODEX_CONFIG` (an inline JSON object)
  applies `-c key=value` TOML overrides to `codex exec`
  (e.g. `'{"model_reasoning_effort":"high"}'`); register a named variant in
  `src/adapters/registry.ts` for a full `CodexExtensionSpec` (incl. MCP).
  `METABENCH_CODEX_BIN` / `METABENCH_CODEX_MODEL` /
  `METABENCH_CODEX_SETUP_TIMEOUT_MS` tune the binary / model / setup timeout.
- **Known limits.** Same trust boundary as claude-code (harness phase
  unsandboxed on the host; grading sandbox separate). Codex's global default
  marketplaces (e.g. `~/.agents/plugins`) stay *visible* as available sources,
  but only spec-installed plugins are active in the run.

## opencode harness (`opencode`)

The `opencode` harness drives the sst/opencode CLI via `opencode run` (CLI
only). opencode is **config-file-driven**, so the harness centerpiece is an
**arbitrary `opencode.json`** — you can test any configuration
(`src/adapters/opencode.ts` + `opencode-config.ts`):

```
export OPENAI_API_KEY=...        # any provider key opencode auto-detects
# inline config (or a path to an opencode.json):
METABENCH_OPENCODE_CONFIG='{"model":"openai/gpt-5","mcp":{...},"agent":{...}}' \
  ./bin/metabench run --harness opencode --benchmark coingen/cn1
METABENCH_OPENCODE_SKILLS=/path/to/skill ./bin/metabench run --harness opencode --benchmark coingen/cn1
```

- **Any configuration, isolated.** `describe()` (once, **outside** the timed
  `adapter.run` window) builds an isolated home from the spec and points opencode
  at it via `OPENCODE_CONFIG` (the written `opencode.json` — model, `mcp`,
  `agent`, `plugin`, `instructions`, `permissions`, providers…), with
  `XDG_CONFIG_HOME` / `XDG_DATA_HOME` redirected to temp dirs so the host
  `~/.config/opencode` + `~/.local/share/opencode` (config, auth, sessions) never
  bleed in. Skills (`SKILL.md` dirs) are copied into
  `<XDG_CONFIG_HOME>/opencode/skills/<name>/`; npm plugins install via
  `opencode plugin <module>`. Temp home removed on exit (`METABENCH_OPENCODE_HOME`
  reuses a fixed one).
- **Auth (explicit env only).** opencode auto-detects provider env keys
  (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `OPENROUTER_API_KEY`, …) and the
  isolated data dir holds no host credentials. The isolated config/data home is
  built for **every** run (bare or augmented, host or containerized), so a bare
  host run never falls back to the host `~/.config/opencode` /
  `~/.local/share/opencode` (config, sessions, stored auth); `describe()` aborts
  if no known provider key is set and the config defines no provider of its own.
- **Run.** `opencode run --format json -m <provider/model> [--agent <a>] --dir
  <workspace> -- <prompt>`. Events are parsed (array- or JSONL-tolerant) by pure,
  unit-tested helpers: usage is **summed across `step_finish` events** (whose
  `cost`/`tokens` live under `part`) — opencode reports a real **dollar cost**
  plus `tokens:{input,output,reasoning,cache:{read,write}}`, so
  `run_cost.cost_usd` is populated (reasoning tokens under `extra`,
  `cache.write` → `cache_creation_tokens`). The final message is the concatenated
  `text` events; provenance (config, skills, plugins, mcp names, home) lands in
  `result.harness.plugins`.
- **Env config (bare harness).** `METABENCH_OPENCODE_CONFIG` (inline JSON or a
  file path), `METABENCH_OPENCODE_SKILLS` (`:`-separated SKILL.md dirs),
  `METABENCH_OPENCODE_PLUGINS` (`:`-separated npm modules), and
  `METABENCH_OPENCODE_AGENT`; register a named variant in code for a fuller
  `OpencodeSpec`. `METABENCH_OPENCODE_BIN` / `METABENCH_OPENCODE_MODEL` /
  `METABENCH_OPENCODE_SETUP_TIMEOUT_MS` tune the binary / model / setup timeout.
- **Known limits.** Same trust boundary as the other harnesses (harness phase
  unsandboxed on the host; grading sandbox separate). Because output is parsed
  after the process exits, the token *budget* is recorded but not enforced
  mid-run (the wall-clock budget still is).

## Constraints

- Benchmarks must not import from `src/` — only shell-out contract.
- Adapters must populate `AdapterRunResult` fully; the runner does file-diffing itself.
- New benchmarks: drop a folder under `benchmarks/<suite>/<task>/` with manifest. No core changes.
- Swift solutions must be Linux-portable: tests/perf run on `swift:6.1-jammy`
  (aarch64) in a container. Guard platform-specific modules/APIs with
  `#if canImport(Glibc)` / `#if canImport(Darwin)` (e.g. `fesetround` via
  `<fenv.h>`, any `Darwin`/`simd` import). `platforms: [.macOS(.v13)]` in
  `Package.swift` does not prevent the Linux build.
- The workspace ignore-list (build artifacts skipped when provisioning/diffing a
  workspace and when fingerprinting a reference) is centralized in
  `src/runner/ignore.ts` (`DEFAULT_WORKSPACE_IGNORE`) and spans ecosystems
  (`.build`, `.swiftpm`, `node_modules`, `target`, `__pycache__`, `.venv`,
  `.bundle`, …). Add a basename there if your toolchain emits a new artifact dir.
