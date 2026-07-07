---
name: create-harness-config
description: >
  Configure or register a Metabench harness variant of a BUILT-IN CLI — the agent's
  identity: model, plugins, MCP servers, skills, config, and auth. Use when adding a
  named variant (like claude-code-omc or a codex reasoning-effort preset), loading
  skills/plugins into claude-code / codex / opencode, selecting a model, or wiring
  auth. For an arbitrary non-built-in CLI use create-custom-harness instead. Source of
  truth: `metabench harness create` (src/cli.ts), the harness.json manifest
  (src/adapters/user-harness.ts), and the per-CLI specs (claude-code-plugins.ts,
  codex-config.ts, opencode-config.ts).
---

# Configure a Metabench harness

A "harness" is the agent CLI under test plus its loaded extensions. Configuration is
the agent's **identity** — model, plugins, MCP servers, skills, auth — built into an
**isolated config dir per run** (it never reads the host `~/.claude` / `~/.codex` /
`~/.config/opencode`). Provenance lands in `result.harness.plugins`.

This skill covers **variants of the three built-in CLIs** (`claude-code`, `codex`,
`opencode`). For a brand-new CLI that isn't one of those three (Cursor, Kilo Code,
Cline, an internal wrapper), you author a **custom** harness bundle instead — see the
`create-custom-harness` skill (`metabench harness install-skill`).

**Scope boundary — don't confuse these:** `network`/`sandbox`, perf sampling
(`METABENCH_PERF_*`), and pricing (`METABENCH_PRICES_FILE`) are **per-benchmark /
per-run** knobs (manifest + env), NOT harness config. This skill covers only the
harness's own setup. See AGENTS.md (**Harness plugins & skills**, **Codex harness**,
**opencode harness**, **Benchmark consistency**).

## Adapters and their spec types

| Harness | Adapter | Manifest block | Auth (explicit env only) |
|---|---|---|---|
| `claude-code` | `ClaudeCodeAdapter` | `claude.plugins` (`ClaudeCodePluginSpec`) | `ANTHROPIC_API_KEY` / `CLAUDE_CODE_OAUTH_TOKEN` |
| `codex` | `CodexAdapter` | `codex.extensions` (`CodexExtensionSpec`) | `OPENAI_API_KEY` / `CODEX_ACCESS_TOKEN` |
| `opencode` | `OpencodeAdapter` | `opencode.spec` (`OpencodeSpec`, arbitrary `opencode.json`) | any provider key (`OPENAI_API_KEY`, `OPENROUTER_API_KEY`, …) |
| `echo` | `EchoAdapter` | — (trusted; copies the reference) | none |

The isolated config dir is built from the spec at `describe()` time (outside the timed
run), so install time is never charged to a repeat. No host credential is ever copied.

## Two ways to configure

### A. Env only (no code, no bundle) — quickest, augments the *bare* harness

- **claude-code skills:** `METABENCH_CLAUDE_SKILLS=/path/a:/path/b` (`:`-separated SKILL.md dirs).
- **codex:** `METABENCH_CODEX_SKILLS`, `METABENCH_CODEX_PLUGINS`, `METABENCH_CODEX_MARKETPLACES`,
  `METABENCH_CODEX_CONFIG` (inline JSON object of `-c key=value` TOML overrides, e.g. `'{"model_reasoning_effort":"high"}'`).
- **opencode:** `METABENCH_OPENCODE_CONFIG` (inline JSON or a path to an `opencode.json`),
  `METABENCH_OPENCODE_SKILLS`, `METABENCH_OPENCODE_PLUGINS`, `METABENCH_OPENCODE_AGENT`.
- **Binary / model / timeout:** `METABENCH_{CLAUDE,CODEX,OPENCODE}_BIN`,
  `METABENCH_{CLAUDE,CODEX,OPENCODE}_MODEL`, `..._SETUP_TIMEOUT_MS`.

These tweak the built-in harness in place without creating a new named row. Put them in
`.env` (see `.env.example`). Use this for a one-off; use a **bundle** (below) when you
want a distinct, reusable, reportable harness.

### B. Named variant — a `harness.json` bundle (declarative, no code)

A named variant is a **bundle**: a directory `<name>/` holding a `harness.json`. It is
discovered automatically from any of (first match wins):

- `harnesses/<name>/` — committed in this repo (a built-in, e.g. `codex`, `claude-code-omc`).
- `<repo>/.metabench/harnesses/<name>/` — project-local & gitignore-able (personal).
- `~/.metabench/harnesses/<name>/` — your user harnesses.

The `<name>` must match `harness.json`'s `name` and not collide with a reserved name
(`echo`, `claude-code`, `claude-code-ruflo`, `codex`, `opencode`). It shows up as its
own harness in `metabench harness list` and in reports — **no `npm run build`, no code.**

**Scaffold it with the CLI** (writes to `<repo>/.metabench/harnesses/<name>/` by default):

```
metabench harness create my-codex-xhigh \
  --type codex \
  --model gpt-5.5 \
  --config '{"model_reasoning_effort":"xhigh"}' \
  --skill ./skills/create-benchmark        # repeatable; --plugin/--marketplace/--extra-arg too
```

Other useful flags: `--from-local [path]` (snapshot a local `.claude`/`.codex`/opencode
config into the profile), `--agent <name>` (opencode default agent), `--claude-md` /
`--agents-md` (bundle instruction files), `--force`/`--overwrite`. Custom harnesses are
**not** creatable here (`--type custom` is rejected — they're hand-authored bundles).

**Or hand-author `harness.json`** — the worked examples in `harnesses/`:

```json
// claude-code variant with a plugin marketplace + MCP + skills
{
  "schema": "metabench/harness/v1",
  "name": "claude-code-omc",
  "type": "claude-code",
  "model": "claude-opus-4-8",
  "version": "2.1.197",
  "claude": {
    "extraArgs": ["--effort", "max"],
    "plugins": {
      "marketplaces": ["https://github.com/ruvnet/ruflo.git#v1.2.3"],
      "install": ["ruflo-core@ruflo"],
      "mcpServers": [{ "name": "ruflo", "command": "npx", "args": ["ruflo@latest", "mcp", "start"] }],
      "skills": [{ "source": "./skills/create-benchmark" }]
    }
  }
}
```

```json
// codex variant that only overrides reasoning effort
{
  "schema": "metabench/harness/v1",
  "name": "codex",
  "type": "codex",
  "model": "gpt-5.5",
  "version": "0.142.5",
  "allowHosts": ["api.openai.com", "chatgpt.com", "auth.openai.com"],
  "codex": { "extensions": { "config": { "model_reasoning_effort": "xhigh" } } }
}
```

Per-type manifest blocks (read the interfaces in `src/adapters/{claude-code-plugins,codex-config,opencode-config}.ts`):

- `claude.plugins` → `marketplaces`, `install` (`plugin@marketplace`), `mcpServers`, `skills`; plus `claude.extraArgs`.
- `codex.extensions` → `marketplaces`, `plugins`, `mcpServers`, `skills`, `config` (TOML overrides like `{ "model_reasoning_effort": "high" }`); plus `codex.extraArgs`.
- `opencode.spec` → `config` (arbitrary `opencode.json`: `model`, `mcp`, `agent`, `plugin`, `instructions`, `permissions`, providers…), `skills`, `plugins`, `agent`; plus `opencode.extraArgs`.
- Manifest-level: `model`, `version` (baked as build-arg `CLI_VERSION` + recorded provenance), `allowHosts` (model/auth egress for `network: model-apis`), `homeDir` (a hand-authored config home), `instructions.{claudeMd,agentsMd}`.
- Prefer **pinning** plugin/CLI versions (via the manifest `version` or `METABENCH_RUFLO_PLUGIN`-style env) for reproducibility.

> Legacy note: the built-in adapters (`echo`, `claude-code`, `claude-code-ruflo`, `codex`,
> `opencode`) are still registered in code via `registry.set(...)` in
> `src/adapters/registry.ts`, and `getAdapter` checks that code registry before falling
> back to bundles. You generally do **not** add new variants there anymore — author a
> `harness.json` bundle instead (no rebuild, and it lives outside the repo if you want).

## Model selection (optional — select or use the default)

`model = --model (CLI) ?? harness.json "model" ?? METABENCH_<HARNESS>_MODEL`. claude-code
and opencode report their model in the stream (recorded either way); **codex emits no
model in its `exec` stream**, so a codex run records the model only when you select one —
otherwise `harness.model` is `<unknown>` and `computed_cost_usd` is absent (the report's
⚠ lint flags it). Pin when you need cross-run cost/identity; otherwise the harness
default just works.

## Container image (only when a benchmark uses `network`/`sandbox`, or any real run)

Real harnesses run the CLI layered onto the benchmark's agent-stage image. Pin it for
reproducibility: the manifest `version` (build-arg `CLI_VERSION`) or
`METABENCH_{CLAUDE,CODEX,OPENCODE}_HARNESS_VERSION`, `METABENCH_HARNESS_BASE_IMAGE`, or a
prebuilt image via `METABENCH_{CLAUDE,CODEX,OPENCODE}_HARNESS_IMAGE`.

## Steps

1. Decide **env** (tweak the bare harness) vs **bundle** (a distinct, reusable, reportable
   variant). Most named variants want a bundle.
2. Pick the base `--type` (claude-code / codex / opencode) and fill its block
   (plugins / MCP / skills / config / model).
3. Scaffold with `metabench harness create` or hand-author `harness.json` (under
   `.metabench/harnesses/<name>/` for a personal one, or `harnesses/<name>/` to commit it).
4. Provide auth in the environment (the isolated dir never reads the host); the adapter
   fails fast before install if auth is missing.
5. **Verify:**
   ```
   metabench harness list                         # your variant appears with its model
   metabench harness validate <name>              # static profile checks
   metabench run --harness <name> --benchmark examples/sha256-node --repeat 1
   ```
   Check the run transcript's `system/init` event lists the loaded slash commands/skills,
   and that `result.harness.plugins` records the resolved plugin set + versions + skills.

## Known limits

- Real harnesses run in a container with only `/workspace` mounted. Restricted network
  modes add the allowlisting proxy on top of that filesystem boundary.
- Plugin/MCP-augmented harnesses inside the container may need additional OS packages in
  the harness image if native dependencies are required.
- `metabench harness create` scaffolds only the three built-in CLI types; a fully custom
  CLI is a hand-authored `type: "custom"` bundle (create-custom-harness skill).
