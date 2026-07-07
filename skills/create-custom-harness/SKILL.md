---
name: create-custom-harness
description: >
  Author a self-contained custom Metabench harness — a hand-authored bundle
  (harness.json with type "custom" + a Dockerfile) that ships its own image and
  invocation command, so an arbitrary agent CLI (Kilo Code, Cline, an internal
  wrapper, your own runner) can be benchmarked like the built-ins. Use when the
  agent is NOT claude-code / codex / opencode. For configuring a variant of one of
  those three (model, plugins, MCP, skills, auth), use create-harness-config
  instead. Source of truth: src/adapters/user-harness.ts (CustomHarnessSpec),
  src/adapters/harness-images.ts, src/adapters/custom.ts, and CLAUDE.md (Harnesses).
---

# Create a custom Metabench harness

A **custom harness** runs a completely different agent CLI than the three built-in
types (`claude-code`, `codex`, `opencode`). It is a **hand-authored bundle**: a
directory `harnesses/<name>/` holding a `harness.json` (`type: "custom"`) plus a
`Dockerfile`. Metabench builds the composed agent image **FROM the benchmark image**
using your Dockerfile, runs your `command` against the task, and grades the result
with the exact same benchmark used for every other harness.

Custom harnesses are **not** scaffolded by `metabench harness create` (that command
snapshots a local `.claude`/`.codex`/opencode config). You author the bundle by hand.

Read first: `CLAUDE.md` section **Harnesses**, and the `CustomHarnessSpec` type in
`src/adapters/user-harness.ts` (the authoritative field list).

## 1. Create the bundle directory

Pick where the harness lives (all three roots are discovered):

- `harnesses/<name>/` — shipped in this repo (built-in).
- `~/.metabench/harnesses/<name>/` — your user harnesses.
- `<repo>/.metabench/harnesses/<name>/` — project-local.

```
mkdir -p harnesses/my-harness
```

The `<name>` must match `harness.json`'s `name` and cannot collide with a reserved
name (`echo`, `claude-code`, `claude-code-ruflo`, `codex`, `opencode`).

## 2. Write `harness.json`

```json
{
  "schema": "metabench/harness/v1",
  "name": "my-harness",
  "type": "custom",
  "model": "my-provider/my-model",
  "version": "1.0.0",
  "custom": {
    "dockerfile": "Dockerfile",
    "command": ["my-agent", "run", "--prompt", "{{PROMPT}}"],
    "authEnv": ["MY_AGENT_API_KEY"],
    "allowHosts": ["api.my-provider.com"]
  }
}
```

- `type` — must be `"custom"`.
- `model` — optional; recorded as the report's model label (cost is wall-clock only —
  a generic CLI has no standard machine-readable token stream, so tokens/USD are 0).
- `version` — optional; recorded as the harness version in provenance (`"custom"` if
  omitted). There is no npm CLI pin for a custom harness.
- `custom.dockerfile` — path relative to the bundle dir (default `"Dockerfile"`). Must
  be a bundle-relative path (no absolute / `~` / `..`).
- `custom.command` — the argv run inside the composed agent container (working dir
  `/workspace`, only `/workspace` mounted). **Prompt delivery**: the task prompt is
  piped to the CLI's **stdin**, unless any token equals `{{PROMPT}}`, in which case it
  is substituted in place (and stdin stays closed) — for CLIs that take the prompt as
  an argument. Prefer stdin for large prompts.
- `custom.authEnv` — optional env var names forwarded (as secrets) into the container,
  e.g. your provider API key. Nothing else from the host is forwarded.
- `custom.allowHosts` — optional model hosts to allow under restricted network modes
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

## 5. Validate

```
metabench harness validate my-harness
```

Validating a custom harness by **name** runs the static checks (schema, Dockerfile
exists + bundle-relative + final `FROM ${BASE_IMAGE}`), then **builds the image and runs
your command once with a hello prompt** to confirm it launches (Docker + the harness auth
in `authEnv` required). `metabench harness validate` with no name stays a fast static
sweep across every profile.

Tuning knobs: `METABENCH_HARNESS_SMOKE_BASE` (default `debian:bookworm-slim`) for the
hello base image, `METABENCH_HARNESS_SMOKE_TIMEOUT_MS` (default 180000).

## 6. Run it

```
metabench run --harness my-harness --benchmark <suite>/<task>
```

It appears in reports alongside every other harness, compared on the same benchmark.

## Checklist

- [ ] `harnesses/<name>/harness.json` with `type: "custom"`, a `command`, matching `name`.
- [ ] `harnesses/<name>/Dockerfile` declaring `ARG BASE_IMAGE` + final `FROM ${BASE_IMAGE}`.
- [ ] The CLI prints the completion JSON block to stdout.
- [ ] `metabench harness validate <name>` passes (static + hello).
