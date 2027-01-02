# Harness adapters

Per-adapter detail moved from the Harnesses section of `AGENTS.md`, which keeps
`echo`, the custom-bundle summary, auth precedence and
`METABENCH_CODEX_PERSIST_AUTH`.

- `claude-code` builds an isolated `CLAUDE_CONFIG_DIR`, using explicit auth env
  first and otherwise copying only a standard file-backed Claude credential. The
  built-in profile selects `claude-fable-5-1` at max effort.
- `codex` builds an isolated `CODEX_HOME`, prefers standard
  `CODEX_HOME`/`~/.codex/auth.json` (ChatGPT plan / file-backed login) and only
  falls back to `OPENAI_API_KEY` / `CODEX_ACCESS_TOKEN` via `codex login` when no
  file-backed login is present, then runs `codex exec`. The built-in profile
  selects `gpt-6-astra` at ultra reasoning effort.
- `grok` installs the native xAI Grok CLI (pinned binary from `x.ai/cli`, not
  npm). The image checks an in-repo sha256 (`GROK_PINNED_SHA256` in
  `src/adapters/harness-images.ts`) before it installs or runs the binary.
  The digest is recorded from the artifact; a version without a pin, `latest`
  included, is refused. `1.0.46` (the default) and `2.0.31` are pinned. A 2.x
  profile signed in through cursor.com needs `api2.cursor.sh` in `allowHosts`.
  It creates an isolated `GROK_HOME`, prefers standard `~/.grok/auth.json`
  (subscription/OIDC login) and only falls back to `XAI_API_KEY` when no
  file-backed login is present, then runs headless
  `grok -p … --output-format streaming-json --always-approve --max-turns 10000`
  (unless `extraArgs` sets `--max-turns`, so long tasks are governed by
  `agent.timeout` rather than the CLI's 512-turn default). The built-in
  profile selects `grok-4.6` at high reasoning effort. Stdout is streamed
  incrementally to `transcript.ndjson` and parsed line-by-line so large image
  tool outputs never buffer the whole transcript in memory. Token and USD usage
  come from the stream `end` event; incomplete/partial cost is reported
  unavailable.
- `cursor` is a shipped custom bundle (`harnesses/cursor`). It installs the
  pinned Cursor Agent CLI only after an in-repo sha256 matches (`cli_sha` in
  `harnesses/cursor/Dockerfile`). Cursor publishes no checksums, so a version
  bump needs new per-architecture digests. It runs headless (`-p --force --trust`, sandbox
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
  The isolated config sets `opencode/service.json` to `{ "disabled": true }`.
  Otherwise any `opencode` command not run with `--standalone`, including setup
  commands, starts `opencode serve --service` on a fixed port (49374 on the
  latest channel), and the service outlives the command.
  From 2.4 on, background subagents run as child sessions that never reach the
  parent's `--format json` stream. Usage is therefore summed from `session_v2`
  in the run's `data/opencode/opencode.db` whenever that store covers the
  stream, so subagent spend is counted.
  OpenCode 2.4 reports a failure only at exit: it writes one `error` event and
  exits 1, even when the session later resumed and finished. With background
  subagents, a request that failed mid-run is reported this way after a later
  subagent result woke the session and it carried on.
  The run is graded `success` when all of these hold:
  - the last turn ended with `stop` and its own text carries a valid
    completion contract;
  - nothing but errors, retries, a `background_wait` notice, or an unanswered
    `step_start` follows that turn;
  - no error was streamed before it.
  The ignored error goes to `opencode.stderr.log`. A cancelled input request
  ("Cancelled a request for input…") stays `agent_error`, because OpenCode then
  stops without waiting for running subagents.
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
