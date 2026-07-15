# Harness Docker Commands — Built-in Reference

What `docker` commands Metabench actually runs for each built-in harness
(`claude-code`, `codex`, `opencode`), from building the benchmark image through
grading. This is a derived reference; the source of truth is the files linked at
the end. Trusted `echo` runs no CLI and is not containerized, so it is not covered.

Placeholders: `<benchmarkDir>` = the benchmark folder, `<suite>`/`<task>` are
the benchmark directory slug (`<task>` is manifest `id`; `<benchmark>` = `<suite>-<task>`), `<model>` is the pinned
model, `<rand>` is a per-container random suffix. Concrete examples use
`<suite>=mining`, `<task>=randomx` (so `<benchmark>=mining-randomx`).

Images are named by **role**:

- **`metabench-benchmark-<benchmark>`** — the answer-free benchmark image. It is
  the base the agent image snaps its CLI onto, and the container Room B grades in
  (no CLI — the judge folder and the agent's output are added at grade time).
  **One per benchmark**, shared across every harness in a matrix.
- **`metabench-benchmark-<benchmark>-base`** — an intermediate local tag used
  only when the manifest declares `docker.prepare`; the generated preparation
  layer turns it into `metabench-benchmark-<benchmark>`.
- **`metabench-agent-<harness>-<benchmark>`** — that benchmark image with the harness
  CLI layered on. **One per harness per benchmark.** N harnesses ⇒ 1 benchmark image
  + N agent images.

Exactly **two containers** do work per repeat: the agent (Room A) and the judge
(Room B). There is no `<cli> --version` probe container — the CLI version is
**locked in code** (`HARNESS_CLI_VERSION`) and baked into the agent image.

---

## 1. The shape at a glance

Two container **roles** come out of one benchmark image, differing by a single
CLI layer:

```
benchmark Dockerfile ──build──▶ metabench-benchmark-<benchmark>      ← Room B grades with THIS (no CLI)
                                        │ build: FROM it + npm i -g <cli>@<locked version>
                                        ▼
                                 metabench-agent-<harness>-<benchmark>   ← Room A agent runs here
                                 (benchmark image + one CLI layer; mounts ONLY /workspace)
```

The full per-repeat sequence (one harness × one benchmark):

| # | Step | Docker? | Command family |
|---|------|---------|----------------|
| 0 | Preflight | yes | `docker version` |
| 1 | Build benchmark image and optional `docker.prepare` layer (answer-free) | yes | `docker build … [--target …] [--build-context …]` + `docker image inspect` |
| 2 | Compose agent image `metabench-agent-<harness>-<benchmark>` | yes | `docker build … --build-arg BASE_IMAGE=<judge> --build-arg CLI_VERSION=<locked>` + inspect |
| 3 | **Run agent — Room A** | yes | `docker run -i --rm … <agentImage> <cli> <args>` |
| 4 | Overlay `expectedOutputs` into grade workspace | **no** | host `fs.copyFile` (not docker) |
| 5 | **Grade — Room B** | yes | `docker run --rm … <judgeImage> /bin/sh -c '<respond>; <judge>'` |
| ⤷ | Restricted network only | yes | egress-gateway `network`/proxy commands (see §6) |

Steps 0–2 run **once per harness+benchmark, outside the timed loop**. Steps 3–5
run **per repeat**; only step 3 (the agent) is inside the measured cost window.
The two containers that ever run are the agent (step 3) and the judge (step 5) —
plus one egress-proxy container only when a benchmark opts into a restricted
network (§6).

---

## 2. Shared seams (same code for all three harnesses)

Every docker call goes through one of these. Per-harness differences are only in
step 2's npm package and step 3's `<bin> <args>` + config mount/env.

### Preflight — `ensureDockerAvailable` (`src/runner/docker.ts:32`)
```sh
docker version
```

### `buildImage` (`src/runner/docker.ts:39`) — used by steps 1 and 2
```sh
docker build -f <benchmarkDir>/<dockerfile> -t <ref> \
  [--target <stage>] [--build-arg <k>=<v> ...] \
  [--build-context <name>=<path> ...] <benchmarkDir>
docker image inspect --format '{{.Id}}' <ref>     # capture id for provenance
```
Builds are memoized per process (`docker.ts:23`), so the toolchain is identical
across stages and build cost is paid once. Step 2 always passes
`--build-arg CLI_VERSION=<locked>` (`harness-images.ts:102`), so the agent image
is reproducible.

When `docker.prepare` is present, step 1 first builds the benchmark Dockerfile as
`metabench-benchmark-<benchmark>-base`, then Metabench builds this generated layer:

```dockerfile
# syntax=docker/dockerfile:1
ARG BASE_IMAGE
FROM ${BASE_IMAGE}
RUN --mount=type=bind,from=workspace,target=/workspace,ro cd /workspace && <prepare command>
```

The second build passes `--build-arg BASE_IMAGE=<base tag>` and
`--build-context workspace=<filesystem workspace>`. Benchmark Dockerfiles do not
own that mount or working-directory wrapper.

### `buildDockerRunArgs` / `launchHarness` (`src/adapters/launch.ts:122`, `:220`) — step 3, Room A
The agent container. Assembled in this exact order:
```sh
docker run -i --rm --name metabench-harness-<rand> \
  [--user <uid:gid>] \                                  # when host is non-root
  [--network <gatewayNet>] [--dns <dns>] \              # restricted network only
  [-e HTTP_PROXY=<url> -e HTTPS_PROXY=<url> -e http_proxy=<url> \
   -e https_proxy=<url> -e ALL_PROXY=<url> -e all_proxy=<url> \
   -e NO_PROXY= -e no_proxy= -e NODE_USE_ENV_PROXY=1] \ # restricted network only
  [-e HOME=/tmp] \                                       # when --user is set
  -v <agentWorkspaceDir>:/workspace \                    # ONLY the problem is mounted
  [-v <configHostDir>:<configContainerDir> ...] \        # per-harness config home
  -w /workspace \
  -e <k>=<v> ...  \                                       # per-harness non-secret env
  [--env-file <tmp 0600 file>] \                          # per-harness auth/secret env
  <agentImage.ref> <bin> <args...>
```
Key invariants:
- **`/benchmark` is never mounted here** — the agent cannot see the judge folder,
  fixtures, or answers through the local filesystem boundary. Committed public
  fixtures are not secret; restricted egress prevents direct repository fetches.
- Secrets go via `--env-file` (temp file, mode `0600`), never `-e`, so tokens
  never appear in the docker argv (`launch.ts:108`).
- A timeout reaps the container with `docker rm -f <name>` (`launch.ts:237`),
  because SIGKILL to the docker client alone leaves the container running.

### `runInContainer` (`src/runner/docker.ts:82`) — step 5, Room B (grading)
```sh
docker run --rm --name metabench-<rand> \
  -v <mount> ... -e <k>=<v> ... -w <workdir> <runArgs...> \
  <judgeImage.ref> /bin/sh -c '<command>'
```
Grading always uses `/bin/sh -c`. The concrete grading run is in §5 (it is
identical for all harnesses because it uses the benchmark image **without** the CLI).

---

## 3. Per-harness — the only things that differ

For each harness, step 2 installs a different npm package into the agent image,
and step 3 runs a different `<bin> <args>` with a different config mount.

| | `claude-code` | `codex` | `opencode` |
|---|---|---|---|
| npm package | `@anthropic-ai/claude-code` | `@openai/codex` | `opencode-ai` |
| locked version | `2.1.207` | `0.144.3` | `1.17.12` |
| in-container bin | `claude` | `codex` | `opencode` |
| subcommand | `-p` (print) | `exec` | `run` |
| config mount (container path) | `/harness-config` | `/harness-codex-home` | `/harness-opencode` |
| config env var | `CLAUDE_CONFIG_DIR` | `CODEX_HOME` | `OPENCODE_CONFIG` + `XDG_CONFIG_HOME` + `XDG_DATA_HOME` |
| model flag | `--model <model>` | `-m <model>` | `-m <model>` |
| prompt delivery | **stdin** | **stdin** | **positional argv** (after `--`) |
| model env fallback | `METABENCH_CLAUDE_MODEL` | `METABENCH_CODEX_MODEL` | `METABENCH_OPENCODE_MODEL` |
| version env override | `METABENCH_CLAUDE_HARNESS_VERSION` | `METABENCH_CODEX_HARNESS_VERSION` | `METABENCH_OPENCODE_HARNESS_VERSION` |

In every case the model flag is omitted entirely when no model is resolved, and
the CLI falls back to its own / its config's default. Non-secret env always
includes `FORCE_COLOR=0` and `NO_COLOR=1`.

The locked version is resolved (`resolveHarnessCliVersion`) in precedence order:
`METABENCH_*_HARNESS_VERSION` env override → the bundle's `harness.json`
`version` (e.g. `harnesses/codex/harness.json`) → the `HARNESS_CLI_VERSION`
code pin (`harness-images.ts`, the fallback for harnesses without a profile).
Bump `version` in the harness bundle to upgrade a built-in.

---

## 4. Per-harness worked commands

Concrete Room A commands, shown with the explicit **open/sandbox** override
(default Docker network; no proxy env), running as a non-root host user (`--user`,
`HOME=/tmp`). The default `model-apis` policy adds the `--network`/proxy block
from §2.

The example benchmark image is `metabench-benchmark-mining-randomx:latest`; agent images
are `metabench-agent-<harness>-mining-randomx:latest`. `CLI_VERSION` is the
locked pin (below); a `--target <stage>` on the step-1 build appears only when a
manifest's `docker` block sets one, which no built-in benchmark does.

### 4.1 `claude-code`

**Step 2 — compose the agent image**
```sh
docker build -f <tmp>/Dockerfile \
  -t metabench-agent-claude-code-mining-randomx:latest \
  --build-arg BASE_IMAGE=metabench-benchmark-mining-randomx:latest \
  --build-arg CLI_VERSION=2.1.207 <tmp>             # Dockerfile: npm i -g @anthropic-ai/claude-code@2.1.207
```

**Step 3 — Room A**
```sh
docker run -i --rm --name metabench-harness-<rand> --user 501:20 -e HOME=/tmp \
  -v <agentWorkspaceDir>:/workspace \
  -v <hostClaudeConfigDir>:/harness-config \        # only when plugins/skills/MCP synthesized
  -w /workspace \
  -e FORCE_COLOR=0 -e NO_COLOR=1 -e CLAUDE_CONFIG_DIR=/harness-config \
  --env-file <tmp 0600 env> \                        # ANTHROPIC_API_KEY / OAuth / base-url, when present
  metabench-agent-claude-code-mining-randomx:latest \
  claude -p --output-format stream-json --verbose --dangerously-skip-permissions --model <model>
# prompt is written to STDIN, not argv
```
Auth keys forwarded via `--env-file`: `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`,
`CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_BASE_URL`, `CLAUDE_CODE_USE_BEDROCK`,
`CLAUDE_CODE_USE_VERTEX` (present values only). Refs: `claude-code.ts:262-270,293-315`.

### 4.2 `codex`

**Step 2 — compose the agent image**
```sh
docker build -f <tmp>/Dockerfile \
  -t metabench-agent-codex-mining-randomx:latest \
  --build-arg BASE_IMAGE=metabench-benchmark-mining-randomx:latest \
  --build-arg CLI_VERSION=0.144.3 <tmp>             # Dockerfile: npm i -g @openai/codex@0.144.3
```

**Step 3 — Room A**
```sh
docker run -i --rm --name metabench-harness-<rand> --user 501:20 -e HOME=/tmp \
  -v <agentWorkspaceDir>:/workspace \
  -v <hostCodexHome>:/harness-codex-home \
  -w /workspace \
  -e FORCE_COLOR=0 -e NO_COLOR=1 -e CODEX_HOME=/harness-codex-home \
  --env-file <tmp 0600 env> \                        # OPENAI_API_KEY / CODEX_ACCESS_TOKEN / OPENAI_BASE_URL
  metabench-agent-codex-mining-randomx:latest \
  codex exec --json --color never --skip-git-repo-check \
    --dangerously-bypass-approvals-and-sandbox \
    -C /workspace --output-last-message /workspace/.codex-last-message.txt \
    -m <model> [-c <key>=<value> ...]                # -c TOML overrides from harness config
# prompt written to STDIN, not argv
```
`-c key=value` pairs come from `codexConfigArgs()` (e.g. `-c model_reasoning_effort=high`).
Refs: `codex.ts:272-286,308-319`, `codex-config.ts:114`.

### 4.3 `opencode`

**Step 2 — compose the agent image**
```sh
docker build -f <tmp>/Dockerfile \
  -t metabench-agent-opencode-mining-randomx:latest \
  --build-arg BASE_IMAGE=metabench-benchmark-mining-randomx:latest \
  --build-arg CLI_VERSION=1.17.12 <tmp>             # Dockerfile: npm i -g opencode-ai@1.17.12
```

**Step 3 — Room A**
```sh
docker run -i --rm --name metabench-harness-<rand> --user 501:20 -e HOME=/tmp \
  -v <agentWorkspaceDir>:/workspace \
  -v <hostOpencodeHome>:/harness-opencode \          # one mount; config/, data/, opencode.json live under it
  -w /workspace \
  -e FORCE_COLOR=0 -e NO_COLOR=1 \
  -e OPENCODE_CONFIG=/harness-opencode/opencode.json \
  -e XDG_CONFIG_HOME=/harness-opencode/config \
  -e XDG_DATA_HOME=/harness-opencode/data \
  --env-file <tmp 0600 env> \                        # provider keys (OPENAI/ANTHROPIC/OPENROUTER/…) + base-urls
  metabench-agent-opencode-mining-randomx:latest \
  opencode run --format json -m <model> [--agent <agent>] --dir /workspace -- "<prompt>"
# NOTE: opencode takes the prompt as a POSITIONAL arg after `--`, unlike claude/codex
```
Forwarded provider keys = `OPENCODE_PROVIDER_ENV` (OpenAI, Anthropic, OpenRouter,
Gemini, Groq, xAI, Mistral, DeepSeek, Cerebras, Together, Fireworks) + `OPENAI_BASE_URL`,
`ANTHROPIC_BASE_URL`. Refs: `opencode.ts:233-244,255-279`, `opencode-config.ts:66`.

---

## 5. Grading (Room B) — identical for every harness

Step 4 is **host filesystem, no docker**: a fresh grading workspace is built from
the benchmark scaffolding, then only the agent's declared `expectedOutputs` are
overlaid with `fs.copyFile` (`orchestrator.ts:909-923`). This is what stops
hardcoding — the agent influences grading solely through those declared files.

Step 5 runs the benchmark image **without the CLI** (`ctx.image`, i.e. the
`metabench-benchmark-<benchmark>` image, not the agent image), `--network=none`, one
container for the benchmark's judge command:

```sh
docker run --rm --name metabench-<rand> \
  -v <gradeWorkspaceDir>:/workspace \
  -v <benchmarkDir>:/benchmark:ro \
  -v <privateJudgeOutputDir>:/out \
  -v <suiteDir>/_shared:/_shared:ro \
  -v <fixtures.json>:/inputs/<file>:ro \             # judge/fixtures.json or _shared/parity-fixtures.json
  -e METABENCH_OUT=/out/judge.json \
  -e METABENCH_WORKSPACE=/workspace \
  -e METABENCH_INPUTS=/inputs/<file> \
  -w /benchmark --network=none \
  metabench-benchmark-mining-randomx:latest \
  /bin/sh -c '<judge_command>'
```
Mount order and env come from `planStage` (`stage.ts:65-124`); the judge command
comes from the loaded manifest defaults. A non-zero exit here scores completion 0
(the agent's output failed to build/run/grade). `--network=none` is appended last
so it wins over any manifest `run_args`. The private output directory contains
only `judge.json`, so agent-controlled code executed during grading cannot rewrite
the repeat's `run.json` or other diagnostics.

---

## 6. Restricted network — the egress gateway (`src/runner/docker-network.ts`)

Modes: `model-apis` (default; harness model/auth hosts plus explicit allowlist),
`open` (explicit override; no gateway and full egress), `none` (no default hosts;
explicit `allow` entries still apply).
For the restricted modes the
runner stands up a proxy gateway **once for the whole repeat loop** (one extra
container beyond the agent + judge), and step 3 attaches the agent to it via the
`--network`/proxy-env block in §2.

```sh
# standup
docker network create --internal <networkName>                          # :50  airtight, no route off-box
docker run -d --rm --name <proxyName> --network <networkName> \          # :57  allowlisting proxy
  --network-alias egress -v <hostProxyDir>:/proxy:ro -v <auditLog>:/auditlog \
  -e METABENCH_PROXY_ALLOW=<allow-csv> -e METABENCH_PROXY_PORT=8888 \
  -e METABENCH_PROXY_LOG=/auditlog/proxy.log node:22-slim node /proxy/proxy.js
docker network connect bridge <proxyName>                               # :80  dual-home: only proxy reaches internet
docker logs <proxyName>                                                 # :108 poll for "metabench-proxy listening"
docker inspect -f '{{.State.Running}}' <proxyName>                      # :112 detect early crash

# teardown (best-effort, errors swallowed)
docker rm -f <proxyName>                                                # :44  remove endpoint first…
docker network rm <networkName>                                        # :45  …then the network
```

---

## 7. Source map

| Concern | File |
|---|---|
| `docker version`, `buildImage`, `runInContainer`, `sanitizeDockerTag` | `src/runner/docker.ts` |
| Agent image compose (embedded Dockerfile, CLI layer), version resolution + `HARNESS_CLI_VERSION` fallback | `src/adapters/harness-images.ts` |
| Locked `version` per built-in harness | `harnesses/<harness>/harness.json` |
| Room A `docker run` argv builder + launch/kill | `src/adapters/launch.ts` |
| Pipeline order, benchmark image name, Room B respond+judge assembly | `src/runner/orchestrator.ts` |
| Stage mounts / env / `--network=none` (pure planner) | `src/runner/stage.ts` |
| `DescribeContext.benchmarkSlug` (agent image name input) | `src/adapters/types.ts` |
| `claude-code` bin/args/config/auth | `src/adapters/claude-code.ts`, `claude-code-plugins.ts` |
| `codex` bin/args/config/auth | `src/adapters/codex.ts`, `codex-config.ts` |
| `opencode` bin/args/config/auth | `src/adapters/opencode.ts`, `opencode-config.ts` |
| Egress gateway (restricted network) | `src/runner/docker-network.ts` |
