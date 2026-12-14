# Harness Docker Commands — Built-in Reference

What `docker` commands Metabench actually runs for each built-in harness
(`antigravity`, `claude-code`, `codex`, `grok`, `kimicode`, `musecode`,
`opencode`), from building the benchmark image through grading. This is a derived reference; the source of truth
is the files linked at the end. Custom bundles such as `cursor` and `deepseek` use the same
seams, but step 2 builds their own `Dockerfile` and step 5 runs their `command`.
Trusted `echo` runs no CLI and is not containerized, so it is not covered.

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

There is no `<cli> --version` probe container — the CLI version is **locked in
code** (`HARNESS_CLI_VERSION`) and baked into the agent image. Setup commands run
before the timed repeats. Each repeat then uses short-lived copy containers to
create workspace images, plus the Room A agent and Room B judge containers.

---

## 1. The shape at a glance

Two container **roles** come out of one benchmark image, differing by a single
CLI layer:

```
benchmark Dockerfile ──build──▶ metabench-benchmark-<benchmark>      ← Room B grades with THIS (no CLI)
                                        │ build: FROM it + <cli>@<locked version> (npm; antigravity/grok/musecode: native binary)
                                        ▼
                                 metabench-agent-<harness>-<benchmark>   ← Room A base
                                 (workspace is copied into a throwaway runtime image;
                                  only a disposable config home is mounted at launch)
```

The full per-repeat sequence (one harness × one benchmark):

| # | Step | Docker? | Command family |
|---|------|---------|----------------|
| 0 | Preflight | yes | `docker version` |
| 1 | Build benchmark image and optional `docker.prepare` layer (answer-free) | yes | `docker build … [--target …] [--build-context …]` + `docker image inspect` |
| 2 | Compose agent image `metabench-agent-<harness>-<benchmark>` | yes | `docker build … --build-arg BASE_IMAGE=<judge> --build-arg CLI_VERSION=<locked>` + inspect |
| 3 | Prepare login/extensions in the composed image | yes, when commands are needed | `docker run -i --entrypoint <cli> … <agentImage> <setup args>` |
| 4 | Copy Room A workspace into a throwaway runtime image | yes | `docker create/start/cp/commit/rm` |
| 5 | **Run agent — Room A** | yes | `docker run -i … <agentRuntimeImage> <cli> <args>` |
| 6 | Assemble the Room B workspace from declared outputs | **no** | host filesystem copy |
| 7 | Copy Room B workspace into an image and **grade** | yes | `docker create/start/cp/commit/rm`, then `docker run --name … <judgeRuntimeImage> /bin/sh -c '<judge>'`, inspect, and explicitly remove |
| ⤷ | Restricted network only | yes | egress-gateway `network`/proxy commands (see §6) |

Steps 0–3 run **once per harness+benchmark, outside the timed loop**. Steps 4–7
run **per repeat**; only step 5 (the agent) is inside the measured cost window.
Restricted network mode also runs one shared egress-proxy container (§6).

The container/image removal shown above is the default cleanup policy.
`metabench run --cleanup <none|container|full>` (env `METABENCH_CLEANUP`,
default `container`) changes it: `none` keeps the per-run containers and
throwaway runtime images for debugging. Stage containers are always named and
retained long enough for state inspection; the default policies then remove
them explicitly. Timed-out containers are stopped, not removed, under `none`;
the egress gateway is always torn down, while `full` additionally removes the
built benchmark/agent images after the whole run.

---

## 2. Shared seams (same code for every harness)

Every Docker call goes through one of these. Per-harness differences are the CLI
package, setup commands, and Room A `<bin> <args>` + config env.

### Preflight — `ensureDockerAvailable` (`src/runner/docker.ts`)
```sh
docker version
```

### `buildImage` (`src/runner/docker.ts`) — used by steps 1 and 2
```sh
docker build -f <benchmarkDir>/<dockerfile> -t <ref> \
  [--target <stage>] [--build-arg <k>=<v> ...] \
  [--build-context <name>=<path> ...] <benchmarkDir>
docker image inspect --format '{{.Id}}' <ref>     # capture id for provenance
```
Builds are memoized per process (`docker.ts`), so the toolchain is identical
across stages and build cost is paid once. Step 2 always passes
`--build-arg CLI_VERSION=<locked>` (`harness-images.ts`), so the agent image
is reproducible.

When `docker.prepare` is present, step 1 first builds the benchmark Dockerfile as
`metabench-benchmark-<benchmark>-base`, then Metabench builds this generated layer:

```dockerfile
# syntax=docker/dockerfile:1
ARG BASE_IMAGE
FROM ${BASE_IMAGE}
RUN --mount=type=bind,from=workspace,target=/workspace,ro cd /workspace && <prepare command>
ARG AGENT_USER
RUN --mount=type=bind,from=workspace,target=/workspace,ro { [ -z "$AGENT_USER" ] || [ "$(id -u)" != 0 ]; } && exit 0; cd /workspace && export HOME=/tmp && <prepare command>
RUN if [ -n "$AGENT_USER" ] && [ "$(id -u)" = 0 ]; then find /tmp -mindepth 1 -maxdepth 1 -exec chown -R "$AGENT_USER" {} +; fi
```

The second build passes `--build-arg BASE_IMAGE=<base tag>`,
`--build-arg AGENT_USER=<uid:gid>` (empty when Metabench runs as root) and
`--build-context workspace=<filesystem workspace>`. On a non-root host the
prepare command therefore runs twice — once for the root judge's `HOME`, once
with `HOME=/tmp` handed to the agent's uid — so it must be idempotent. Benchmark Dockerfiles do not
own that mount or working-directory wrapper.

### Setup commands (`src/adapters/setup-command.ts`) — step 3

Login and configured plugin/marketplace/MCP commands execute through the CLI in
the composed harness image, never through an extension-enabled host CLI:

```sh
docker run -i --name metabench-setup-<rand> --entrypoint <cli> \
  [--env-file <tmp 0600 file>] [--user <uid:gid>] \
  -v <ownedSeedHome>:<containerHome>:rw \
  -w <containerHome> -e HOME=<containerHome> \
  -e <config-home-var>=<containerHome> \
  <agentImage.ref> <setup args...>
docker rm -f metabench-setup-<rand>
docker ps -a --format '{{.Names}}'                  # verify removal
```

The seed home is the only host mount. The setup process receives an explicit,
minimal environment; auth uses the temporary env file. Local marketplace trees
are copied under the owned seed before launch rather than mounted separately.
Setup uses Docker's default network so package/plugin installation can run.
Configured extensions still receive harness credentials and must be trusted.

### Workspace image + `launchHarness` (`src/runner/docker.ts`, `src/adapters/launch.ts`) — steps 4–5, Room A

Metabench first copies the Room A workspace into a throwaway image with
`docker create/start/exec/cp/stop/commit`, then verifies removal of the copy
container. The agent launch is assembled in this order:

```sh
docker run -i --name metabench-harness-<rand> \
  [--env-file <tmp 0600 file>] \                         # auth/secret env
  [--user <uid:gid>] \                                  # when host is non-root
  [--network <gatewayNet>] [--dns <dns>] \              # restricted network only
  [-e HTTP_PROXY=<url> -e HTTPS_PROXY=<url> -e http_proxy=<url> \
   -e https_proxy=<url> -e ALL_PROXY=<url> -e all_proxy=<url> \
   -e NO_PROXY= -e no_proxy= -e NODE_USE_ENV_PROXY=1] \ # restricted network only
  [-e HOME=/tmp] \                                       # when --user is set
  [-v <configHostDir>:<configContainerDir> ...] \        # disposable per-repeat config home
  -w /workspace \
  -e <k>=<v> ... \                                       # non-secret env
  <agentRuntimeImage.ref> <bin> <args...>
```

Key invariants:

- `/workspace` is copied into the runtime image, not bind-mounted from the host.
- **`/benchmark` is never mounted here** — the agent cannot see the judge folder,
  fixtures, or answers through the local filesystem boundary. Committed public
  fixtures are not secret (they ship in git and in the npm package); restricted
  egress filters by hostname only (§6), so it does not keep them from the agent.
- Secrets go via a temporary mode-`0600` `--env-file`, keeping their literal
  values out of the Docker client argv (`launch.ts`). Credential/config homes
  are disposable per repeat.
- Persisted outputs receive exact-match redaction for known secret values. That
  does not reliably catch transformed or encoded values. Raw-scrubbed secrets
  must be at least 12 UTF-8 bytes and not numeric or trivially common; unsafe
  values are rejected before launch. Use dedicated, revocable, least-privilege
  credentials. A stronger boundary requires an external credential broker that
  keeps reusable secrets outside the agent.
- On exit, Metabench copies `/workspace` back, then retries and verifies removal
  of the named container and throwaway runtime image. Cleanup failure prevents a
  clean harness exit. A timeout also reaps the daemon-side container explicitly.
  With `--cleanup none` the container and runtime image are kept instead; a
  killed container is stopped rather than removed.

### `runInContainer` (`src/runner/docker.ts`) — step 7, Room B (grading)
```sh
docker run --name metabench-<rand> \
  -v <mount> ... -e <k>=<v> ... -w <workdir> <runArgs...> \
  <judgeImage.ref> /bin/sh -c '<command>'
```
Grading always uses `/bin/sh -c`. The named container is retained until its
state is inspected, then explicitly removed unless `--cleanup none` keeps it.
The concrete grading run is in §5 (it is identical for all harnesses because
it uses the benchmark image **without** the CLI).

---

## 3. Per-harness — the only things that differ

For each harness, step 2 installs a different CLI into the agent image (an npm
package, grok's native binary from `x.ai/cli` (in-repo sha256, currently a
placeholder until the digest is filled in), musecode's sha256-verified
native binary from Meta's release manifest, or antigravity's sha512-verified
native binary from Google); steps 3 and 5 use that CLI's setup and run arguments
with its config home.

| | `antigravity` | `claude-code` | `codex` | `grok` | `kimicode` | `musecode` | `opencode` |
|---|---|---|---|---|---|---|---|
| CLI package | native binary (Google tarball) | `@anthropic-ai/claude-code` | `@openai/codex` | native binary (`x.ai/cli`, in-repo sha256) | `@moonshot-ai/kimi-code` | native binary (Meta release manifest) | `@opencode/cli` |
| locked version | `1.5.11` | `2.1.291` | `0.160.1` | `1.0.46` | `2.1.1` | `1.4.6-R6000.1` | `2.0.32` |
| in-container bin | `agy` | `claude` | `codex` | `grok` | `kimi` | `muse` | `opencode` |
| subcommand | `-p` (prompt) | `-p` (print) | `exec` | `-p` (prompt) | `-p` (prompt) | `exec` | `run` |
| config mount (container path) | `/harness-antigravity-home` | `/harness-config` | `/harness-codex-home` | `/harness-grok-home` | `/harness-kimicode-home` | `/harness-musecode-home` | `/harness-opencode` |
| config env var | `HOME` | `CLAUDE_CONFIG_DIR` | `CODEX_HOME` | `GROK_HOME` | `KIMI_CODE_HOME` | `XDG_CONFIG_HOME` + `XDG_DATA_HOME` | `OPENCODE_CONFIG` + `XDG_CONFIG_HOME` + `XDG_DATA_HOME` |
| model flag | `--model <model>` | `--model <model>` | `-m <model>` | `-m <model>` | `-m __kimi_env_model__` | `--model <model>` | `-m <model>` |
| prompt delivery | **argv** (value of `-p`) | **stdin** | **stdin** | **positional argv** (after `-p`) | **positional argv** (after `-p`) | **positional argv** (after `--`) | **positional argv** (after `--`) |
| model env fallback | `METABENCH_ANTIGRAVITY_MODEL` | `METABENCH_CLAUDE_MODEL` | `METABENCH_CODEX_MODEL` | `METABENCH_GROK_MODEL` | `METABENCH_KIMICODE_MODEL` | `METABENCH_MUSECODE_MODEL` | `METABENCH_OPENCODE_MODEL` |
| version env override | `METABENCH_ANTIGRAVITY_HARNESS_VERSION` | `METABENCH_CLAUDE_HARNESS_VERSION` | `METABENCH_CODEX_HARNESS_VERSION` | `METABENCH_GROK_HARNESS_VERSION` | `METABENCH_KIMICODE_HARNESS_VERSION` | `METABENCH_MUSECODE_HARNESS_VERSION` | `METABENCH_OPENCODE_HARNESS_VERSION` |

Except for Kimi's fixed in-memory env alias, the model flag is omitted when no
model is resolved and the CLI falls back to its own/config default. Non-secret
env always includes `FORCE_COLOR=0` and `NO_COLOR=1`.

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
  --build-arg CLI_VERSION=2.1.291 <tmp>             # Dockerfile: npm i -g @anthropic-ai/claude-code@2.1.291
```

**Step 5 — Room A**
```sh
docker run -i --name metabench-harness-<rand> --env-file <tmp 0600 env> \
  --user 501:20 -e HOME=/tmp \
  -v <disposableClaudeHome>:/harness-config \
  -w /workspace \
  -e FORCE_COLOR=0 -e NO_COLOR=1 -e CLAUDE_CONFIG_DIR=/harness-config \
  <agentRuntimeImage.ref> \
  claude -p --output-format stream-json --verbose --dangerously-skip-permissions --model <model>
# prompt is written to STDIN, not argv
```
Auth keys forwarded via `--env-file`: `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`,
`CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_BASE_URL` (present values only), plus any
names the profile declares in `authEnv` — the only way `CLAUDE_CODE_USE_BEDROCK`
/ `CLAUDE_CODE_USE_VERTEX` and their cloud credentials reach the container.
Refs: `claude-code.ts`, `launch.ts`.

### 4.2 `codex`

**Step 2 — compose the agent image**
```sh
docker build -f <tmp>/Dockerfile \
  -t metabench-agent-codex-mining-randomx:latest \
  --build-arg BASE_IMAGE=metabench-benchmark-mining-randomx:latest \
  --build-arg CLI_VERSION=0.160.1 <tmp>             # Dockerfile: npm i -g @openai/codex@0.160.1
```

**Step 5 — Room A**
```sh
docker run -i --name metabench-harness-<rand> --env-file <tmp 0600 env> \
  --user 501:20 -e HOME=/tmp \
  -v <disposableCodexHome>:/harness-codex-home \
  -w /workspace \
  -e FORCE_COLOR=0 -e NO_COLOR=1 -e CODEX_HOME=/harness-codex-home \
  <agentRuntimeImage.ref> \
  codex exec --json --color never --skip-git-repo-check \
    --dangerously-bypass-approvals-and-sandbox \
    -C /workspace --output-last-message /workspace/.codex-last-message.txt \
    -m <model> [-c <key>=<value> ...]                # non-secret TOML + MCP env-name config
# prompt written to STDIN, not argv
```
`-c key=value` pairs come from `codexConfigArgs()` (for example,
`-c model_reasoning_effort=high`) and MCP environment-name mappings. Literal
secret-looking config keys are rejected; secret values belong in referenced
environment variables.
Refs: `codex.ts`, `codex-config.ts`.

### 4.3 `opencode`

**Step 2 — compose the agent image**
```sh
docker build -f <tmp>/Dockerfile \
  -t metabench-agent-opencode-mining-randomx:latest \
  --build-arg BASE_IMAGE=metabench-benchmark-mining-randomx:latest \
  --build-arg CLI_VERSION=2.0.32 <tmp>              # Dockerfile: npm i -g @opencode/cli@2.0.32
```

**Step 5 — Room A**
```sh
docker run -i --name metabench-harness-<rand> --env-file <tmp 0600 env> \
  --user 501:20 -e HOME=/tmp \
  -v <disposableOpencodeHome>:/harness-opencode \    # config/, data/, opencode.json
  -w /workspace \
  -e FORCE_COLOR=0 -e NO_COLOR=1 \
  -e NO_PROXY=localhost,127.0.0.1,::1,0.0.0.0 \
  -e no_proxy=localhost,127.0.0.1,::1,0.0.0.0 \
  -e OPENCODE_CONFIG=/harness-opencode/opencode.json \
  -e XDG_CONFIG_HOME=/harness-opencode/config \
  -e XDG_DATA_HOME=/harness-opencode/data \
  <agentRuntimeImage.ref> \
  opencode run --standalone --auto --format json -m <model> [--agent <agent>] -- "<prompt>"
# NOTE: opencode takes the prompt as a POSITIONAL arg after `--`, unlike claude/codex
```
Forwarded provider keys = `OPENCODE_PROVIDER_ENV` (OpenAI, Anthropic, OpenRouter,
Gemini, Groq, xAI, Mistral, DeepSeek, Cerebras, Together, Fireworks) + `OPENAI_BASE_URL`,
`ANTHROPIC_BASE_URL`. Refs: `opencode.ts`, `opencode-config.ts`.

### 4.4 `kimicode`

**Step 2 — compose the agent image**
```sh
docker build -f <tmp>/Dockerfile \
  -t metabench-agent-kimicode-mining-randomx:latest \
  --build-arg BASE_IMAGE=metabench-benchmark-mining-randomx:latest \
  --build-arg CLI_VERSION=2.1.1 <tmp>              # Node >=22.19, npm CLI + ripgrep
```

**Step 5 — Room A**
```sh
docker run -i --name metabench-harness-<rand> --env-file <tmp 0600 env> \
  --user 501:20 -e HOME=/tmp \
  -v <disposableKimicodeHome>:/harness-kimicode-home \
  -w /workspace \
  -e FORCE_COLOR=0 -e NO_COLOR=1 -e KIMI_CODE_HOME=/harness-kimicode-home \
  <agentRuntimeImage.ref> \
  kimi -m __kimi_env_model__ -p "<prompt>" --output-format stream-json
```
If that process exits on `provider.api_error: 520 status code` or
`provider.api_error: 524 status code`, Metabench keeps the same home and
workspace and runs
`kimi --continue -m __kimi_env_model__ -p "<resume>" --output-format stream-json`
after a 15s/30s/60s backoff until the call succeeds or the agent deadline
passes. Quota and other provider errors are not resumed.
Metabench generates a minimal maximum-thinking config and supplies the chosen
model through Kimi's explicit `KIMI_MODEL_*` in-memory alias. `kimi-k3` defaults
to its 1,000,000-token context, overridable with
`KIMI_MODEL_MAX_CONTEXT_SIZE`. The protected env file must carry
`KIMI_MODEL_API_KEY`. The built-in harness profile supplies
`KIMI_MODEL_BASE_URL=https://api.moonshot.cn/v1` and
`KIMI_MODEL_PROVIDER_TYPE=openai`; caller environment values override those
defaults for another automation-permitted API or local deployment.
Subscription/OAuth credentials and `api.kimi.com` are rejected because Kimi
subscriptions prohibit non-interactive batch use. The restricted network
allowlist is derived from the resolved API endpoint. The image guarantees Node
22.19+ and installs `ripgrep`, avoiding Kimi's runtime tool download. Token
counts come from Kimi Code's internal usage journal; absent machine-readable
USD pricing is represented as unavailable rather than zero.

### 4.5 `musecode`

**Step 2 — compose the agent image**
```sh
docker build -f <tmp>/Dockerfile \
  -t metabench-agent-musecode-mining-randomx:latest \
  --build-arg BASE_IMAGE=metabench-benchmark-mining-randomx:latest \
  --build-arg CLI_VERSION=1.4.6-R6000.1 <tmp>      # native binary from Meta's release manifest, sha256-verified
```

**Step 5 — Room A**
```sh
docker run -i --name metabench-harness-<rand> --env-file <tmp 0600 env> \
  --user 501:20 -e HOME=/tmp \
  -v <disposableMusecodeHome>:/harness-musecode-home \
  -w /workspace \
  -e FORCE_COLOR=0 -e NO_COLOR=1 \
  -e XDG_CONFIG_HOME=/harness-musecode-home/config \
  -e XDG_DATA_HOME=/harness-musecode-home/data \
  <agentRuntimeImage.ref> \
  muse exec --json --yolo --session-id <uuid> --model <model> --effort high -- "<prompt>"
```
Step 2 reads the pinned release manifest from `lookaside.facebook.com`, downloads
the `x86_linux` or `aarch64_linux` artifact, and verifies its sha256 before
installing `/usr/local/bin/muse`. `CLI_VERSION=latest` resolves the current
release through `https://api.meta.ai/muse-code/channels/muse-stable`. Both hosts
are build-time only; the runtime allowlist is `api.meta.ai` (model API and model
catalog) and `auth.meta.com` (OAuth refresh).

`--yolo` is required inside the agent container: it disables Muse's approval
prompts and its own bubblewrap sandbox and trusts `/workspace` for the run. The
profile's `extraArgs` supply the effort (`--effort`, alias
`--reasoning-effort`: `minimal` … `ultra`; the Meta provider rejects `none`).
The built-in profile pins `--contributor-mode off` to retain the requested
checkpoint.
Auth is a file-backed Muse `auth.json` copied into the disposable config home
(`METABENCH_MUSECODE_HOME`, else the standard `~/.config/muse`); only without one
does the protected env file carry `META_API_KEY`. The `--json` stream has no
token usage, so Metabench sums the `model_completed` records from the session
logs under `$XDG_DATA_HOME/muse/sessions/`, including available subagent and
reminder-agent logs. The pinned CLI can omit skill-reminder logs. These runs
retain captured counts but have `usage_complete: false` and are excluded from
comparable token and cost statistics. Muse's `input_tokens` include cached tokens, so `tokens_in`
subtracts cache reads. The CLI records no USD, so raw cost is unavailable rather
than zero.

### 4.6 `antigravity`

**Step 2 — compose the agent image**
```sh
docker build -f <tmp>/Dockerfile \
  -t metabench-agent-antigravity-mining-randomx:latest \
  --build-arg BASE_IMAGE=metabench-benchmark-mining-randomx:latest \
  --build-arg CLI_VERSION=1.5.11 <tmp>     # native tarball from Google, sha512-verified
```

**Step 5 — Room A**
```sh
docker run -i --name metabench-harness-<rand> \
  --user 501:20 -e HOME=/tmp \
  -v <disposableAntigravityHome>:/harness-antigravity-home \
  -w /workspace \
  -e HOME=/harness-antigravity-home -e AGY_CLI_DISABLE_AUTO_UPDATE=true \
  -e FORCE_COLOR=0 -e NO_COLOR=1 -e CI=1 \
  <agentRuntimeImage.ref> \
  agy -p "<prompt>" --output-format stream-json --dangerously-skip-permissions \
    --disable-slash-commands --model <model> \
    --log-file /harness-antigravity-home/agy.log --effort high
```
Step 2 downloads the `linux_amd64` or `linux_arm64` tarball from
`storage.googleapis.com`, checks it against the sha512 pinned in
`harness-images.ts`, and installs its single `antigravity` member as a
root-owned `/usr/local/bin/agy`. Runtime sets `AGY_CLI_DISABLE_AUTO_UPDATE=true`
to disable CLI updates. Other versions (and `CLI_VERSION=latest`) read Google's update manifest
(`antigravity-cli-auto-updater-…run.app/manifests/linux_<arch>.json`), which
must name the requested version. Both hosts are build-time only; the runtime
allowlist is `daily-cloudcode-pa.googleapis.com` (model API),
`oauth2.googleapis.com` (token refresh), `www.googleapis.com` and
`lh3.googleusercontent.com` (account eligibility check). Telemetry, feature
flags and the updater stay blocked and show up as `proxy_denied` warnings.

The later `HOME` wins, so agy keeps all state in the disposable home. Its only
subscription credential is `.gemini/antigravity-cli/antigravity-oauth-token`, which agy
rewrites on refresh: Metabench writes `METABENCH_ANTIGRAVITY_OAUTH_TOKEN` there
when set, else copies the file from `METABENCH_ANTIGRAVITY_HOME` or
`~/.gemini/antigravity-cli`. That token env is not forwarded. A profile that
declares `authEnv: ["GEMINI_API_KEY"]` instead writes `settings.json` with
`modelProvider: gemini` and forwards `GEMINI_API_KEY`. agy 1.5.8 added Carbon
and Hydrogen to that catalog; Neon is still registered as a Developer API
custom model (`API_PROVIDER_GOOGLE_GEMINI`), and Carbon and Hydrogen stay on
the same path. `agy.log` names the
account, so it stays in the home, which is removed after the run. The profile's
`extraArgs` supply the effort (`--effort`; Argon accepts `low`, `medium` and
`high`). `--print-timeout` is never passed, because on expiry agy exits 0 with a
SUCCESS result and zero usage. Tokens come from the stream's `result` usage;
`input_tokens` excludes cache reads and `output_tokens` includes thinking. A
run cut short sums its finished `agent_response` steps and is marked
`usage_complete: false`. A `GOAWAY` / `server_shutting_down` close, or a stream
interrupted with "please continue", resumes the same `--conversation` up to
three times inside the remaining agent budget; each process's token counts are
added together. The CLI records no USD, so raw cost is unavailable
rather than zero.

---

## 5. Grading (Room B) — identical for every harness

Step 6 is **host filesystem, no Docker**: a fresh grading workspace is built from
the benchmark scaffolding, then only the agent's declared `output.files` are
overlaid with `fs.copyFile` (`orchestrator.ts`). This is what stops hardcoding —
the agent influences grading solely through those declared files. A benchmark
can opt into `output.includeWorkspace: true`, which copies the agent's whole
workspace instead: a weaker boundary, since the agent then controls the build tree.

Step 7 copies that workspace into a throwaway image derived from the benchmark
image **without the CLI**, then runs the judge command with `--network=none`:

```sh
docker run --name metabench-<rand> \
  --mount type=bind,source=<benchmarkDir>,target=/benchmark,readonly \
  --mount type=bind,source=<privateJudgeOutputDir>,target=/out \
  --mount type=bind,source=<suiteDir>/_shared,target=/_shared,readonly \   # only when _shared/ exists
  --mount type=bind,source=<inputs-only.json>,target=/inputs/<file>,readonly \  # answers-stripped copy of judge/fixtures.json or _shared/parity-fixtures.json (src/runner/answers.ts)
  -e METABENCH_OUT=/out/judge.json \
  -e METABENCH_WORKSPACE=/workspace \
  -e METABENCH_INPUTS=/inputs/<file> \
  -w /benchmark --network=none \
  <judgeRuntimeImage.ref> \
  /bin/sh -c '<judge_command>'
```
Mount order and env come from `planStage` (`stage.ts`); the judge command
comes from the loaded manifest defaults. A non-zero exit here scores completion 0
(the agent's output failed to build/run/grade). `--network=none` is appended last
so it wins over any manifest `run_args`. The named container is inspected and
then explicitly removed unless `--cleanup none` keeps it. The private output directory contains
only `judge.json`, so agent-controlled code executed during grading cannot rewrite
the repeat's `run.json` or other diagnostics.

---

## 6. Restricted network — the egress gateway (`src/runner/docker-network.ts`)

Modes: `model-apis` (default; harness model/auth hosts plus explicit allowlist),
`open` (explicit override; no gateway and full egress), `none` (no default hosts;
explicit `allow` entries still apply).
For the restricted modes the
runner stands up a proxy gateway **once for the whole repeat loop** (one extra
container beyond the agent + judge), and step 5 attaches the agent to it via the
`--network`/proxy-env block in §2.

```sh
# standup
docker network create --internal <networkName>                          # internal: no route off-box
docker run -d --rm --name <proxyName> --network <networkName> \          # allowlisting proxy
  --network-alias egress --mount type=bind,source=<hostProxyDir>,target=/proxy,readonly \
  --mount type=bind,source=<auditLog>,target=/auditlog \
  -e METABENCH_PROXY_ALLOW=<allow-csv> -e METABENCH_PROXY_PORT=8888 \
  -e METABENCH_PROXY_LOG=/auditlog/proxy.log node:22-slim node /proxy/proxy.js
docker network connect bridge <proxyName>                               # dual-home: only proxy reaches internet
docker logs <proxyName>                                                 # poll for "metabench-proxy listening"
docker inspect -f '{{.State.Running}}' <proxyName>                      # detect early crash

# teardown (retried, inspected, and required to succeed)
docker rm -f <proxyName>                                                # remove endpoint first…
docker inspect <proxyName>                                              # absence must be confirmed
docker network rm <networkName>                                        # …then the network
docker network inspect <networkName>                                   # absence must be confirmed
```

The proxy allowlists by CONNECT hostname only. It does not inspect TLS or the SNI
server name, so an allowlisted host on a shared CDN can front other origins on
that CDN.

`proxy.log` records only the decision and a bounded reason/error code. It never
stores the requested authority, because an agent can place credential text in a
CONNECT hostname. Proxy/network teardown is retried and verified; a cleanup
failure fails the run instead of being silently accepted. These containers do
not receive harness credentials.

---

## 7. Source map

| Concern | File |
|---|---|
| `docker version`, `buildImage`, `runInContainer`, `sanitizeDockerTag` | `src/runner/docker.ts` |
| Agent image compose (embedded Dockerfile, CLI layer), version resolution + `HARNESS_CLI_VERSION` fallback | `src/adapters/harness-images.ts` |
| Containerized login/plugin/MCP setup | `src/adapters/setup-command.ts` |
| Locked `version` per built-in harness | `harnesses/<harness>/harness.json` |
| Room A `docker run` argv builder + launch/kill | `src/adapters/launch.ts` |
| Pipeline order, benchmark image name, Room B judge assembly | `src/runner/orchestrator.ts` |
| Answers-stripped `$METABENCH_INPUTS` fixtures | `src/runner/answers.ts` |
| Stage mounts / env / `--network=none` (pure planner) | `src/runner/stage.ts` |
| `DescribeContext.benchmarkSlug` (agent image name input) | `src/adapters/types.ts` |
| `claude-code` bin/args/config/auth | `src/adapters/claude-code.ts`, `claude-code-plugins.ts` |
| `codex` bin/args/config/auth | `src/adapters/codex.ts`, `codex-config.ts` |
| `grok` bin/args/auth/usage | `src/adapters/grok.ts` |
| `kimicode` bin/args/config/auth/usage | `src/adapters/kimicode.ts` |
| `musecode` bin/args/auth/usage | `src/adapters/musecode.ts` |
| `antigravity` bin/args/auth/usage | `src/adapters/antigravity.ts` |
| `opencode` bin/args/config/auth | `src/adapters/opencode.ts`, `opencode-config.ts` |
| `custom` bundles (e.g. `cursor`, `deepseek`) | `src/adapters/custom.ts`, `harnesses/<name>/` |
| Egress gateway (restricted network) | `src/runner/docker-network.ts` |
