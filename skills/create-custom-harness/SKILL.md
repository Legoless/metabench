---
name: create-custom-harness
description: >
  Author a self-contained custom Metabench harness — a hand-authored bundle
  (harness.json with type "custom" + a Dockerfile) that ships its own image and
  invocation command, so an arbitrary agent CLI (Kilo Code, Cline, an internal
  wrapper, your own runner) can be benchmarked like the built-ins. Use when the
  agent is NOT antigravity / claude-code / codex / grok / kimicode / musecode / opencode. For configuring a variant
  of one of those seven (model, plugins, MCP, skills, auth), use create-harness-config
  instead. Source of truth: UserHarnessManifest in
  https://github.com/Legoless/metabench/blob/main/src/adapters/user-harness.ts,
  plus harness-images.ts and custom.ts in
  https://github.com/Legoless/metabench/tree/main/src/adapters, and the
  Harnesses section of https://github.com/Legoless/metabench/blob/main/AGENTS.md.
---

# Create a custom Metabench harness

A **custom harness** runs a completely different agent CLI than the seven built-in
types (`antigravity`, `claude-code`, `codex`, `grok`, `kimicode`, `musecode`, `opencode`). It is a **hand-authored bundle**: a
directory `<name>/` holding a `harness.json` (`type: "custom"`) plus a
`Dockerfile`. Metabench builds the composed agent image **FROM the benchmark image**
using your Dockerfile, runs your `command` against the task, and grades the result
with the exact same benchmark used for every other harness.

Custom harnesses are **not** scaffolded by `metabench harness create`; that command
creates named variants of the built-in CLI types. You author the bundle by hand.

Read first: the **Harnesses** section of
[AGENTS.md](https://github.com/Legoless/metabench/blob/main/AGENTS.md), and the
`UserHarnessManifest` type in
[`src/adapters/user-harness.ts`](https://github.com/Legoless/metabench/blob/main/src/adapters/user-harness.ts)
(the authoritative field list).

## 1. Create the bundle directory

Pick where the harness lives (all three roots are discovered, first match wins):

- `./.metabench/harnesses/<name>/` — project-local.
- `~/.metabench/harnesses/<name>/` — your user harnesses.
- `harnesses/<name>/` — in a metabench clone, ships it as a bundled harness.

```
mkdir -p .metabench/harnesses/my-harness
```

The `<name>` must match `harness.json`'s `name` and cannot collide with a reserved
name (`echo`, `antigravity`, `claude-code`, `codex`, `grok`, `kimicode`, `musecode`, `opencode`, or another
bundled harness such as `claude-code-omc`, `cursor`, or `deepseek`).

## 2. Write `harness.json`

```json
{
  "name": "my-harness",
  "type": "custom",
  "model": "my-provider/my-model",
  "effort": "not_applicable",
  "version": "1.0.0",
  "dockerfile": "Dockerfile",
  "command": ["my-agent", "run", "--prompt", "{{PROMPT}}"],
  "envFile": "~/.config/my-agent/metabench.env",
  "authEnv": ["MY_AGENT_API_KEY"],
  "allowHosts": ["api.my-provider.com"]
}
```

- `type` — must be `"custom"`.
- `effort` — required; declare the effort actually configured by your command or
  CLI settings. Use `"not_applicable"` only when the CLI has no effort control;
  `"none"` means an explicit zero-reasoning setting. This declaration records the
  setting; it does not configure an arbitrary CLI.
- `model` — optional; recorded as the report's model label. A generic CLI has no
  standard machine-readable token stream, so token and USD usage are unavailable
  unless the bundle reports them via the usage file (see "Reporting token usage" below).
- `version` — optional; recorded as the harness version in provenance (`"custom"` if
  omitted). There is no npm CLI pin for a custom harness.
- `dockerfile` — path relative to the bundle dir (default `"Dockerfile"`). Must
  be a bundle-relative path (no absolute / `~` / `..`).
- `command` — the argv run inside the composed agent container (working dir
  `/workspace`; Metabench has copied the task there). **Prompt delivery**: the task
  prompt is
  piped to the CLI's **stdin**, unless any token equals `{{PROMPT}}`, in which case it
  is substituted in place (and stdin stays closed) — for CLIs that take the prompt as
  an argument. Prefer stdin for large prompts.
- `authEnv` — optional env var names forwarded (as secrets) into the container,
  e.g. your provider API key. Values from the shell or Metabench's caller-CWD
  `.env` override matching keys in `envFile`.
- `envFile` — optional dotenv file forwarded in full. Relative paths resolve from
  the bundle; `~` and absolute paths are supported. Use an external secret file when
  possible. A bundle-relative file is inside the Docker build context, so add it to
  `.dockerignore` before using broad `COPY` instructions.
- `allowHosts` — optional model hosts to allow under restricted network modes
  (`model-apis` / `none`); without these a restricted-network custom run has no egress.

## 3. Write the `Dockerfile`

It **must** declare `ARG BASE_IMAGE` and build its **final stage** `FROM ${BASE_IMAGE}`
so your CLI layers onto the benchmark's answer-free agent-stage image (this keeps the
agent image identical to the judge image except for your added layer). Metabench passes
`BASE_IMAGE` as a build-arg; the build context is the bundle dir (so the Dockerfile can
`COPY` bundled files).

```dockerfile
# syntax=docker/dockerfile:1
ARG BASE_IMAGE
FROM ${BASE_IMAGE}
# Install your agent CLI onto the benchmark toolchain. The base is apt-based
# (Debian/Ubuntu) or already provides what you need.
RUN set -eux; \
    # e.g. npm i -g my-agent-cli@1.0.0   (or pip install, curl, COPY a binary, ...)
    true
```

Do **not** set a `WORKDIR` or touch `/workspace` — Metabench copies the workspace
into the runtime image and passes `-w /workspace` at run time.

## 4. Emit the completion contract

Grading is harness-agnostic. Your CLI must print the Metabench **completion JSON block**
to **stdout** as its final output (a fenced ```json block or a bare JSON object; the last
valid one wins):

```json
{ "success": true, "outputs": ["path/you/created.ext"] }
```

Every declared output must exist in `/workspace` and have been written by your run. If
your CLI can be told to end with a specific final message, have it print this block.

## 5. Write run.json metrics (optional)

Without this, token and USD usage are unavailable and cost is wall-clock only. To report
usage, have a script in your image (run by `command`, e.g. a wrapper that invokes your
CLI and then parses its logs) write this canonical payload to **`$METABENCH_RUN`** before
it exits. The agent can write that path as well, so delete any existing file after the CLI
exits and before writing your own payload (as `harnesses/cursor/run.py` does); otherwise an
agent can plant a fake, free usage record:

```json
{
  "tokens_in": 1200,
  "tokens_out": 300,
  "cache_read_tokens": 0,
  "cache_creation_tokens": 0,
  "cost_usd": 0.05,
  "models": [
    { "model": "my-provider/my-model", "tokens_in": 1200, "tokens_out": 300,
      "cache_read_tokens": 0, "cache_creation_tokens": 0, "cost_usd": 0.05 }
  ]
}
```

- The four flat token/cache fields are required and authoritative. `tokens_in` is
  **non-cached** input; cached reads belong in `cache_read_tokens`. `cost_usd` is
  optional; omit it when no machine-readable dollar figure exists. Omission means
  unavailable, never a genuine zero.
- `models` is optional. When present, use the same field names for one entry per
  model the CLI invoked; each entry requires the four token/cache fields and may omit
  `cost_usd`.
- `usage_complete` is an optional boolean. Set it to `false` when token capture is
  missing or partial, including when some model calls or retries lack usage.
  Captured counters remain diagnostic, but token, model, and derived-cost statistics
  exclude the repeat. Raw USD availability depends independently on whether
  `cost_usd` was reported.
- There is **no timing field**: wall-clock time is measured by Metabench itself, outside
  the harness, around the whole agent run.

Metabench validates the file after the run and removes it before workspace
diffing or grading. A malformed file does not fail correctness: it is logged and
token and USD usage remain unavailable. Omitting only `cost_usd` preserves the token
counts for read-time comparable cost while raw USD remains unavailable.

## 6. Validate

```
metabench harness validate my-harness
```

Validating a custom harness by **name** runs the static checks (schema, Dockerfile and
`envFile` exist, Dockerfile is bundle-relative + final `FROM ${BASE_IMAGE}`), then
**builds the image and runs your command once with a hello prompt** to confirm it
launches (Docker + usable harness auth required). `metabench harness validate` with no
name stays a fast static sweep across every profile.

Tuning knobs: `METABENCH_HARNESS_SMOKE_BASE` (default `debian:bookworm-slim`) for the
hello base image, `METABENCH_HARNESS_SMOKE_TIMEOUT_MS` (default 180000).

## 7. Run it

```
metabench run --harness my-harness --benchmark <suite>/<task>
```

It appears in reports alongside every other harness, compared on the same benchmark.

## Checklist

- [ ] `<name>/harness.json` (under a root from §1) with `type: "custom"`, a `command`, matching `name`, and the required `effort`.
- [ ] `<name>/Dockerfile` declaring `ARG BASE_IMAGE` + final `FROM ${BASE_IMAGE}`.
- [ ] The CLI prints the completion JSON block to stdout.
- [ ] `metabench harness validate <name>` passes (static + hello).
