# Harness Docker Commands — Built-in Reference

What `docker` commands metabench actually runs for each built-in harness
(`claude-code`, `codex`, `opencode`), from building the benchmark image through
grading. This is a derived reference; the source of truth is the files linked at
the end. Trusted `echo` runs no CLI and is not containerized, so it is not covered.

Placeholders: `<benchmarkDir>` = the benchmark folder, `<suite>`/`<task>` come
from the manifest, `<model>` is the pinned model, `<rand>` is a per-container
random suffix, `<baseId12>` is the first 12 hex of the benchmark image's
`sha256` id. Concrete examples use `<suite>=mining`, `<task>=randomx`.

---

## 1. The shape at a glance

Two container **roles** come out of one benchmark image, and they differ by a
single layer:

```
benchmark Dockerfile ──docker build──▶ benchmark image (answer-free)
                                        │
                    ┌───────────────────┴───────────────────┐
                    │ Room A (agent)                          │ Room B (grading)
                    │ + harness CLI layer  = composed image   │ same image, NO CLI
                    │ docker run … <cli>                      │ docker run … /bin/sh -c 'respond; judge'
                    │ mounts ONLY /workspace                  │ mounts grade workspace + /benchmark (judge)
                    └─────────────────────────────────────────┘
```

The full per-repeat sequence (one harness × one benchmark):

| # | Step | Docker? | Command family |
|---|------|---------|----------------|
| 0 | Preflight | yes | `docker version` |
| 1 | Build benchmark image (answer-free) | yes | `docker build … [--target …]` + `docker image inspect` |
| 2 | Compose agent image (layer CLI on) | yes | `docker build … --build-arg BASE_IMAGE=<step1>` + inspect |
| 3 | Probe CLI version | yes | `docker run --rm <composed> <bin> --version` |
| 4 | **Run agent — Room A** | yes | `docker run -i --rm … <composed> <cli> <args>` |
| 5 | Overlay `expectedOutputs` into grade workspace | **no** | host `fs.copyFile` (not docker) |
| 6 | **Grade — Room B** | yes | `docker run --rm … <benchImage> /bin/sh -c '<respond>; <judge>'` |
| ⤷ | Restricted network only | yes | egress-gateway `network`/proxy commands (see §6) |

Steps 0–3 run **once per harness+benchmark, outside the timed loop**. Steps 4–6
run **per repeat**; only step 4 is inside the measured cost window.

---

## 2. Shared seams (same code for all three harnesses)

Every docker call goes through one of these. Per-harness differences are only in
step 2's npm package and step 4's `<bin> <args>` + config mount/env.

### Preflight — `ensureDockerAvailable` (`src/runner/docker.ts:25`)
```sh
docker version
```

### `buildImage` (`src/runner/docker.ts:32`) — used by steps 1 and 2
```sh
docker build -f <benchmarkDir>/<dockerfile> -t <ref> \
  [--target <stage>] [--build-arg <k>=<v> ...] <benchmarkDir>
docker image inspect --format '{{.Id}}' <ref>     # capture id for provenance
```
Builds are memoized per process (`docker.ts:23`), so the toolchain is identical
across stages and build cost is paid once.

### `buildDockerRunArgs` / `launchHarness` (`src/adapters/launch.ts:122`, `:220`) — step 4, Room A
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
  <composedAgentImage.ref> <bin> <args...>
```
Key invariants:
- **`/benchmark` is never mounted here** — the agent cannot see the judge folder,
  fixtures, or answers (anti-cheat).
- Secrets go via `--env-file` (temp file, mode `0600`), never `-e`, so tokens
  never appear in the docker argv (`launch.ts:108`).
- A timeout reaps the container with `docker rm -f <name>` (`launch.ts:237`),
  because SIGKILL to the docker client alone leaves the container running.

### `runInContainer` (`src/runner/docker.ts:75`) — step 6, Room B (grading)
```sh
docker run --rm --name metabench-<rand> \
  -v <mount> ... -e <k>=<v> ... -w <workdir> <runArgs...> \
  <image.ref> /bin/sh -c '<command>'
```
Grading always uses `/bin/sh -c`. The concrete grading run is in §5 (it is
identical for all harnesses because it uses the benchmark image **without** the
CLI).

---

## 3. Per-harness — the only things that differ

For each harness, step 2 installs a different npm package into the composed
image, and step 4 runs a different `<bin> <args>` with a different config mount.

| | `claude-code` | `codex` | `opencode` |
|---|---|---|---|
| npm package | `@anthropic-ai/claude-code` | `@openai/codex` | `opencode-ai` |
| in-container bin | `claude` | `codex` | `opencode` |
| subcommand | `-p` (print) | `exec` | `run` |
| config mount (container path) | `/harness-config` | `/harness-codex-home` | `/harness-opencode` |
| config env var | `CLAUDE_CONFIG_DIR` | `CODEX_HOME` | `OPENCODE_CONFIG` + `XDG_CONFIG_HOME` + `XDG_DATA_HOME` |
| model flag | `--model <model>` | `-m <model>` | `-m <model>` |
| prompt delivery | **stdin** | **stdin** | **positional argv** (after `--`) |
| model env fallback | `METABENCH_CLAUDE_MODEL` | `METABENCH_CODEX_MODEL` | `METABENCH_OPENCODE_MODEL` |

In every case the model flag is omitted entirely when no model is resolved, and
the CLI falls back to its own / its config's default. Non-secret env always
includes `FORCE_COLOR=0` and `NO_COLOR=1`.

---

## 4. Per-harness worked commands

Concrete Room A commands, shown in **open/sandbox** network mode (default
network; no proxy env), running as a non-root host user (`--user`, `HOME=/tmp`).
Add the `--network`/proxy block from §2 for restricted modes.

The example benchmark tag is `metabench-mining-randomx:latest` — the default,
since that manifest declares no docker block. A tag like `…:<stage>` (plus a
`--target <stage>` on the step-1 build) appears only when a manifest's `docker`
block sets `target`/`image`; no built-in benchmark currently does.

### 4.1 `claude-code`

**Step 2 — compose the agent image**
```sh
docker build -f <tmp>/Dockerfile \
  -t metabench-agent-claude-code-<baseId12>:latest \
  --build-arg BASE_IMAGE=metabench-mining-randomx:latest \
  [--build-arg CLI_VERSION=<pinned>] <tmp>          # Dockerfile: npm i -g @anthropic-ai/claude-code@<ver>
```

**Step 4 — Room A**
```sh
docker run -i --rm --name metabench-harness-<rand> --user 501:20 -e HOME=/tmp \
  -v <agentWorkspaceDir>:/workspace \
  -v <hostClaudeConfigDir>:/harness-config \        # only when plugins/skills/MCP synthesized
  -w /workspace \
  -e FORCE_COLOR=0 -e NO_COLOR=1 -e CLAUDE_CONFIG_DIR=/harness-config \
  --env-file <tmp 0600 env> \                        # ANTHROPIC_API_KEY / OAuth / base-url, when present
  metabench-agent-claude-code-<baseId12>:latest \
  claude -p --output-format stream-json --verbose --dangerously-skip-permissions --model <model>
# prompt (instructions + "\n\n" + task) is written to STDIN, not argv
```
Auth keys forwarded via `--env-file`: `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`,
`CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_BASE_URL`, `CLAUDE_CODE_USE_BEDROCK`,
`CLAUDE_CODE_USE_VERTEX` (present values only). Refs: `claude-code.ts:254-263,286-308`.

### 4.2 `codex`

**Step 2 — compose the agent image**
```sh
docker build -f <tmp>/Dockerfile \
  -t metabench-agent-codex-<baseId12>:latest \
  --build-arg BASE_IMAGE=metabench-mining-randomx:latest \
  [--build-arg CLI_VERSION=<pinned>] <tmp>          # Dockerfile: npm i -g @openai/codex@<ver>
```

**Step 4 — Room A**
```sh
docker run -i --rm --name metabench-harness-<rand> --user 501:20 -e HOME=/tmp \
  -v <agentWorkspaceDir>:/workspace \
  -v <hostCodexHome>:/harness-codex-home \
  -w /workspace \
  -e FORCE_COLOR=0 -e NO_COLOR=1 -e CODEX_HOME=/harness-codex-home \
  --env-file <tmp 0600 env> \                        # OPENAI_API_KEY / CODEX_ACCESS_TOKEN / OPENAI_BASE_URL
  metabench-agent-codex-<baseId12>:latest \
  codex exec --json --color never --skip-git-repo-check \
    --dangerously-bypass-approvals-and-sandbox \
    -C /workspace --output-last-message /workspace/.codex-last-message.txt \
    -m <model> [-c <key>=<value> ...]                # -c TOML overrides from harness config
# prompt written to STDIN, not argv
```
`-c key=value` pairs come from `codexConfigArgs()` (e.g. `-c model_reasoning_effort=high`).
Refs: `codex.ts:258-278,301-312`, `codex-config.ts:114`.

### 4.3 `opencode`

**Step 2 — compose the agent image**
```sh
docker build -f <tmp>/Dockerfile \
  -t metabench-agent-opencode-<baseId12>:latest \
  --build-arg BASE_IMAGE=metabench-mining-randomx:latest \
  [--build-arg CLI_VERSION=<pinned>] <tmp>          # Dockerfile: npm i -g opencode-ai@<ver>
```

**Step 4 — Room A**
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
  metabench-agent-opencode-<baseId12>:latest \
  opencode run --format json -m <model> [--agent <agent>] --dir /workspace -- "<prompt>"
# NOTE: opencode takes the prompt as a POSITIONAL arg after `--`, unlike claude/codex
```
Forwarded provider keys = `OPENCODE_PROVIDER_ENV` (OpenAI, Anthropic, OpenRouter,
Gemini, Groq, xAI, Mistral, DeepSeek, Cerebras, Together, Fireworks) + `OPENAI_BASE_URL`,
`ANTHROPIC_BASE_URL`. Refs: `opencode.ts:221-235,248-272`, `opencode-config.ts:66`.

---

## 5. Grading (Room B) — identical for every harness

Step 5 is **host filesystem, no docker**: a fresh grading workspace is built from
the benchmark scaffolding, then only the agent's declared `expectedOutputs` are
overlaid with `fs.copyFile` (`orchestrator.ts:898-923`). This is what stops
hardcoding — the agent influences grading solely through those declared files.

Step 6 runs the benchmark image **without the CLI** (`ctx.image`, not the composed
image), `--network=none`, one container for `respond` then `judge`:

```sh
docker run --rm --name metabench-<rand> \
  -v <gradeWorkspaceDir>:/workspace \
  -v <benchmarkDir>:/benchmark:ro \
  -v <repeatDir>:/out \
  -v <suiteDir>/_shared:/_shared:ro \
  -v <fixtures.json>:/inputs/<file>:ro \             # judge/fixtures.json or _shared/parity-fixtures.json
  -e METABENCH_OUT=/out/test-result.json \
  -e METABENCH_WORKSPACE=/workspace \
  -e METABENCH_INPUTS=/inputs/<file> \
  -w /benchmark --network=none \
  metabench-mining-randomx:latest \
  /bin/sh -c 'set -e
export METABENCH_OUT=/out/outputs.json
<respond_command>
export METABENCH_RESPONSES=/out/outputs.json
export METABENCH_OUT=/out/test-result.json
cd /benchmark
<judge_command>'
```
Mount order and env come from `planStage` (`stage.ts:65-124`); the combined
script from `orchestrator.ts:929-937`. A non-zero exit here scores completion 0
(the agent's output failed to build/run/grade). `--network=none` is appended last
so it wins over any manifest `run_args`.

---

## 6. Restricted network — the egress gateway (`src/runner/docker-network.ts`)

Modes: `open` (no gateway — default network, full egress), `model-apis`
(only allowlisted hosts), `none` (empty allowlist). For the restricted modes the
runner stands up a proxy gateway **once for the whole repeat loop**, and step 4
attaches the agent to it via the `--network`/proxy-env block in §2.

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
| `docker version`, `buildImage`, `runInContainer` | `src/runner/docker.ts` |
| Composed agent image (embedded Dockerfile, CLI layer) | `src/adapters/harness-images.ts` |
| Room A `docker run` argv builder + launch/kill | `src/adapters/launch.ts` |
| Pipeline order, build `--target`, Room B respond+judge assembly | `src/runner/orchestrator.ts` |
| Stage mounts / env / `--network=none` (pure planner) | `src/runner/stage.ts` |
| `claude-code` bin/args/config/auth | `src/adapters/claude-code.ts`, `claude-code-plugins.ts` |
| `codex` bin/args/config/auth | `src/adapters/codex.ts`, `codex-config.ts` |
| `opencode` bin/args/config/auth | `src/adapters/opencode.ts`, `opencode-config.ts` |
| Egress gateway (restricted network) | `src/runner/docker-network.ts` |
