---
name: create-harness-config
description: >
  Configure or register a metabench harness — the agent's identity, plugins, MCP
  servers, skills, model, and auth. Use when adding a named harness variant (like
  claude-code-ruflo), loading skills/plugins into claude-code / codex / opencode,
  selecting a model, or wiring auth. Source of truth: src/adapters/registry.ts and
  the per-CLI specs (claude-code-plugins.ts, codex-config.ts, opencode-config.ts).
---

# Configure a metabench harness

A "harness" is the agent CLI under test plus its loaded extensions. Configuration is
the agent's **identity** — plugins, MCP servers, skills, model, auth — built into an
**isolated config dir per run** (it never reads the host `~/.claude` / `~/.codex` /
`~/.config/opencode`). Provenance lands in `result.harness.plugins`.

**Scope boundary — don't confuse these:** `network`/`sandbox`, perf sampling
(`METABENCH_PERF_*`), and pricing (`METABENCH_PRICES_FILE`) are **per-benchmark /
per-run** knobs (manifest + env), NOT harness config. This skill covers only the
harness's own setup. See AGENTS.md (**Harness plugins & skills**, **Codex harness**,
**opencode harness**, **Benchmark consistency**).

## Adapters and their spec types

| Harness | Adapter | Spec type | Auth (explicit env only) |
|---|---|---|---|
| `claude-code` | `ClaudeCodeAdapter` | `ClaudeCodePluginSpec` | `ANTHROPIC_API_KEY` / `CLAUDE_CODE_OAUTH_TOKEN` |
| `codex` | `CodexAdapter` | `CodexExtensionSpec` | `OPENAI_API_KEY` / `CODEX_ACCESS_TOKEN` |
| `opencode` | `OpencodeAdapter` | `OpencodeSpec` (arbitrary `opencode.json`) | any provider key (`OPENAI_API_KEY`, `OPENROUTER_API_KEY`, …) |
| `echo` | `EchoAdapter` | — (trusted; copies the reference) | none |

The isolated config dir is built from the spec at `describe()` time (outside the timed
run), so install time is never charged to a repeat. No host credential is ever copied.

## Two ways to configure

### A. Env only (no code) — quickest

- **claude-code skills:** `METABENCH_CLAUDE_SKILLS=/path/a:/path/b` (`:`-separated SKILL.md dirs).
- **codex:** `METABENCH_CODEX_SKILLS`, `METABENCH_CODEX_PLUGINS`, `METABENCH_CODEX_MARKETPLACES`,
  `METABENCH_CODEX_CONFIG` (inline JSON object of `-c key=value` TOML overrides, e.g. `'{"model_reasoning_effort":"high"}'`).
- **opencode:** `METABENCH_OPENCODE_CONFIG` (inline JSON or a path to an `opencode.json`),
  `METABENCH_OPENCODE_SKILLS`, `METABENCH_OPENCODE_PLUGINS`, `METABENCH_OPENCODE_AGENT`.
- **Binary / model / timeout:** `METABENCH_{CLAUDE,CODEX,OPENCODE}_BIN`,
  `METABENCH_{CLAUDE,CODEX,OPENCODE}_MODEL`, `..._SETUP_TIMEOUT_MS`.

These augment the **bare** harness without a code change. Put them in `.env` (see
`.env.example`).

### B. Named variant (code) — a distinct, reusable harness

Register in `src/adapters/registry.ts` so it shows up as its own harness in reports
(model `claude-code-ruflo` is the worked example). Pattern:

```ts
registry.set("claude-code-ruflo", (opts: AdapterOptions) => {
  const plugins: ClaudeCodePluginSpec = {
    marketplaces: ["ruvnet/ruflo"],
    install: ["ruflo-core@ruflo"],
    mcpServers: [{ name: "ruflo", command: "npx", args: ["ruflo@latest", "mcp", "start"] }],
    skills: [/* { source, name? } */],
  };
  const ccOpts: ClaudeCodeAdapterOptions = { name: "claude-code-ruflo", plugins };
  if (opts.model) ccOpts.model = opts.model;
  return new ClaudeCodeAdapter(ccOpts);
});
```
- codex → `CodexExtensionSpec` (`marketplaces`, `plugins`, `mcpServers`, `skills`,
  `config` TOML overrides like `{ model_reasoning_effort: "high" }`).
- opencode → `OpencodeSpec` (`config` is an arbitrary `opencode.json`: `model`, `mcp`,
  `agent`, `plugin`, `instructions`, `permissions`, providers…; plus `skills`, `agent`).
- Read the spec interfaces in `src/adapters/{claude-code-plugins,codex-config,opencode-config}.ts`.
- Prefer **pinning** versions via env (e.g. `METABENCH_RUFLO_PLUGIN`) for reproducibility.

## Model selection (optional — select or use the default)

`model = opts.model ?? METABENCH_<HARNESS>_MODEL`, set via `--model` on the CLI, the
env var, or a registered variant. claude-code and opencode report their model in the
stream (recorded either way); **codex emits no model in its `exec` stream**, so a codex
run records the model only when you select one — otherwise `harness.model` is
`<unknown>` and `computed_cost_usd` is absent (the report's ⚠ lint flags it). Pin when
you need cross-run cost/identity; otherwise the harness default just works.

## Container image (only when a benchmark uses `network`/`sandbox`)

Restricted/sandboxed benchmarks run the CLI in a Linux image built from an embedded
Dockerfile. Pin it for reproducibility: `METABENCH_{CLAUDE,CODEX,OPENCODE}_HARNESS_VERSION`
(build-arg `CLI_VERSION`), `METABENCH_HARNESS_BASE_IMAGE`, or supply a prebuilt image
via `METABENCH_{CLAUDE,CODEX,OPENCODE}_HARNESS_IMAGE`.

## Steps

1. Decide **env** (augment the bare harness) vs **named variant** (a distinct,
   reusable harness in reports).
2. Pick the adapter + fill its spec (plugins / MCP / skills / config / model).
3. Provide auth in the environment (the isolated dir never reads the host); the
   adapter fails fast before install if auth is missing.
4. (Variant) add the `registry.set(...)` entry; `npm run build`.
5. **Verify:**
   ```
   npm run build
   ./bin/metabench run --harness <name> --benchmark diagnostics/hello --no-docker --repeat 1
   ```
   Check the run transcript's `system/init` event lists the loaded slash commands/skills,
   and that `result.harness.plugins` records the resolved plugin set + versions + skills.

## Known limits

- The harness phase runs unsandboxed on the host **unless** the benchmark sets
  `network`/`sandbox` (which containerizes it) — independent of this config.
- Plugin/MCP-augmented harnesses inside the restricted container are a follow-up
  (native MCP deps may be missing from the slim image); the bare augmented harness
  runs unsandboxed on the host as usual.
