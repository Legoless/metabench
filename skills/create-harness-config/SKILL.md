---
name: create-harness-config
description: >
  Configure or register a Metabench harness variant of a BUILT-IN CLI — the agent's
  identity: model, plugins, MCP servers, skills, config, and auth. Use when adding a
  named variant (like claude-code-omc or a codex reasoning-effort preset), loading
  skills/plugins into claude-code / codex / opencode, configuring kimicode, grok,
  musecode, or antigravity, selecting a model, or wiring auth. For an arbitrary non-built-in CLI use
  create-custom-harness instead. Source of truth: `metabench harness create`, the
  harness.json manifest
  (https://github.com/Legoless/metabench/blob/main/src/adapters/user-harness.ts),
  and the per-CLI specs in
  https://github.com/Legoless/metabench/tree/main/src/adapters.
---

# Configure a Metabench harness

A "harness" is the agent CLI under test plus its loaded extensions. Configuration is
the agent's **identity** — model, plugins, MCP servers, skills, auth — built into an
**isolated config dir per run**. Where supported, it may copy the CLI's standard
credential file, but never host settings, plugins, history, or other config.
Provenance lands in `result.harness.plugins`.

This skill covers **variants of the seven built-in CLIs** (`antigravity`, `claude-code`,
`codex`, `grok`, `kimicode`, `musecode`, `opencode`). For a brand-new CLI that isn't one of those
(Cursor, Kilo Code, Cline, an internal wrapper), you author a **custom** harness
bundle instead — see the `create-custom-harness` skill (`metabench harness install-skill`).

**Scope boundary — don't confuse these:** `network`/`sandbox` and pricing
(`METABENCH_PRICES_FILE`) are **per-benchmark / per-run** knobs (manifest + env),
NOT harness config. This skill covers only the harness's own setup. See the
**Harnesses** section of
[AGENTS.md](https://github.com/Legoless/metabench/blob/main/AGENTS.md).

## Adapters and their spec types

| Harness | Adapter | Manifest fields | Auth |
|---|---|---|---|
| `claude-code` | `ClaudeCodeAdapter` | root harness settings | env/caller `.env`, then `${CLAUDE_CONFIG_DIR:-~/.claude}/.credentials.json` |
| `codex` | `CodexAdapter` | root harness settings | `${CODEX_HOME:-~/.codex}/auth.json`, then `OPENAI_API_KEY` / `CODEX_ACCESS_TOKEN` |
| `grok` | `GrokAdapter` | model/version/allowHosts/authEnv/extraArgs | `${GROK_HOME:-~/.grok}/auth.json`, then `XAI_API_KEY` |
| `kimicode` | `KimicodeAdapter` | model/baseUrl/providerType/version/allowHosts/authEnv/extraArgs | `KIMI_MODEL_*` env/caller `.env` only |
| `musecode` | `MusecodeAdapter` | model/version/allowHosts/authEnv/extraArgs | `${XDG_CONFIG_HOME:-~/.config}/muse/auth.json` (or `METABENCH_MUSECODE_HOME`), then `META_API_KEY` |
| `antigravity` | `AntigravityAdapter` | model/version/allowHosts/authEnv/extraArgs | `METABENCH_ANTIGRAVITY_OAUTH_TOKEN` (the token file's JSON), then `${METABENCH_ANTIGRAVITY_HOME:-~/.gemini/antigravity-cli}/antigravity-oauth-token` |
| `opencode` | `OpencodeAdapter` | root harness settings | provider env/caller `.env`, then `${XDG_DATA_HOME:-~/.local/share}/opencode/auth.json` |
| `echo` | `EchoAdapter` | — (trusted, test-only via `METABENCH_TEST_ECHO_ADAPTER=1`; copies the reference) | none |

The isolated config dir is built from the spec at `describe()` time (outside the timed
run), so install time is never charged to a repeat. Copied credentials are mode `0600`.
On macOS a Claude Keychain-only login is read into the isolated home; if that
fails, use an environment token or an explicit `METABENCH_CLAUDE_CONFIG_DIR`.
Codex keyring-only logins cannot be copied; use an environment token, or an
explicit `METABENCH_*_HOME` containing file-backed auth.
Muse Code keeps macOS logins in the Keychain, which cannot be copied either; use
`META_API_KEY`, or a `METABENCH_MUSECODE_HOME` holding a Linux `auth.json`.
Kimi Code requires `KIMI_MODEL_API_KEY` plus an automation-permitted API or local
deployment; subscription/OAuth credentials are not copied.
Login and extension setup commands run inside the composed harness image with only the
Metabench-owned seed mounted and an explicit environment. Local marketplace sources are
copied under that seed. Configured extensions receive harness credentials, so install
only extensions you trust.

## Two ways to configure

### A. Env only (no code, no bundle) — quickest, augments the *bare* harness

- **claude-code skills:** `METABENCH_CLAUDE_SKILLS=/path/a:/path/b` (`:`-separated SKILL.md dirs).
- **codex:** `METABENCH_CODEX_SKILLS`, `METABENCH_CODEX_PLUGINS`, `METABENCH_CODEX_MARKETPLACES`,
  `METABENCH_CODEX_CONFIG` (inline JSON object of `-c key=value` TOML overrides, e.g. `'{"model_reasoning_effort":"high"}'`),
  `METABENCH_CODEX_HOME` (file-backed auth preferred), `OPENAI_API_KEY` / `CODEX_ACCESS_TOKEN` (fallback only).
- **grok:** `METABENCH_GROK_MODEL`, `METABENCH_GROK_HOME`
  (file-backed auth preferred), `XAI_API_KEY` (fallback only).
- **kimicode:** `METABENCH_KIMICODE_MODEL` plus the official `KIMI_MODEL_*`
  env-only provider settings.
- **musecode:** `METABENCH_MUSECODE_MODEL`, `METABENCH_MUSECODE_HOME`
  (file-backed auth preferred), `META_API_KEY` (fallback only).
- **antigravity:** `METABENCH_ANTIGRAVITY_MODEL`, `METABENCH_ANTIGRAVITY_OAUTH_TOKEN`
  (wins; the way to authenticate cloud workers), `METABENCH_ANTIGRAVITY_HOME`.
- **opencode:** `METABENCH_OPENCODE_CONFIG` (inline JSON or a path to an `opencode.json`),
  `METABENCH_OPENCODE_SKILLS`, `METABENCH_OPENCODE_PLUGINS`, `METABENCH_OPENCODE_AGENT`.
- **Model:** `METABENCH_{ANTIGRAVITY,CLAUDE,CODEX,GROK,KIMICODE,MUSECODE,OPENCODE}_MODEL`. Setup-timeout
  overrides remain CLI-specific.

These tweak the built-in harness in place without creating a new named row. Put them in
`.env` (see `.env.example`). Use this for a one-off; use a **bundle** (below) when you
want a distinct, reusable, reportable harness.

### B. Named variant — a `harness.json` bundle (declarative, no code)

A named variant is a **bundle**: a directory `<name>/` holding a `harness.json`. It is
discovered automatically from any of (first match wins):

- `./.metabench/harnesses/<name>/` — project-local & gitignore-able (personal).
- `~/.metabench/harnesses/<name>/` — your user harnesses.
- the bundled `harnesses/<name>/` shipped with Metabench (e.g. `codex`, `claude-code-omc`).

The `<name>` must match `harness.json`'s `name` and not collide with a reserved name
(`echo`, `antigravity`, `claude-code`, `codex`, `grok`, `kimicode`, `musecode`, `opencode`, or
another bundled harness such as `claude-code-omc` or `cursor`); reserved names load only from the
bundled dir. It shows up as its own harness in `metabench harness list` and in
reports — **no `npm run build`, no code.**

**Scaffold it with the CLI** (writes to `./.metabench/harnesses/<name>/` by default):

```
metabench harness create my-codex-xhigh \
  --type codex \
  --model gpt-6-astra \
  --config '{"model_reasoning_effort":"xhigh"}' \
  --skill ./skills/create-benchmark        # repeatable; --plugin/--marketplace/--extra-arg too
```

Other useful flags: `--agent <name>` (opencode default agent) and
`--force`/`--overwrite`. Custom harnesses are
**not** creatable here (`--type custom` is rejected — they're hand-authored bundles).

**Or hand-author `harness.json`** — the worked examples in the bundled `harnesses/`:

```json
// claude-code variant with a pinned plugin marketplace
{
  "name": "claude-code-omc",
  "type": "claude-code",
  "model": "claude-fable-5-1",
  "allowHosts": ["api.anthropic.com", "platform.claude.com", "claude.ai"],
  "version": "2.1.291",
  "extraArgs": ["--effort", "max"],
  "marketplaces": ["https://github.com/Yeachan-Heo/oh-my-claudecode.git#v5.2.0"],
  "plugins": ["oh-my-claudecode@omc"]
}
```

```json
// codex variant that only overrides reasoning effort
{
  "name": "codex",
  "type": "codex",
  "model": "gpt-6-astra",
  "version": "0.160.1",
  "allowHosts": ["api.openai.com", "chatgpt.com", "auth.openai.com"],
  "config": { "model_reasoning_effort": "ultra" }
}
```

The root fields are translated according to `type`:

- Claude Code, Codex, and OpenCode use root `skills` and `plugins` arrays.
- Grok and Muse Code profiles use `model`, `version`, `allowHosts`, `authEnv`, and
  `extraArgs` only (`skills`/`plugins`/`config`/etc. are rejected). Muse Code's
  effort is an `extraArgs` flag (`--effort minimal|low|medium|high|xhigh|max|ultra`;
  the Meta provider rejects `none`). Antigravity profiles take the same fields;
  effort is `--effort low|medium|high|xhigh|max` (Gemini 4 Argon accepts low,
  medium and high), and the adapter rejects its own flags (`-p`, `--model`,
  `--output-format`, `--log-file`, `--print-timeout`, `--sandbox`, session resume).
- Kimi Code profiles use `model`, `baseUrl`, `providerType`, `version`,
  `allowHosts`, `authEnv`, and `extraArgs`; caller `KIMI_MODEL_BASE_URL` and
  `KIMI_MODEL_PROVIDER_TYPE` values override the profile endpoint defaults.
  Metabench generates a minimal maximum-thinking config for the fixed env-model alias.
  `skills`, `plugins`, `marketplaces`, `mcpServers`, `config`, and `agent` are rejected.
- `marketplaces` and `mcpServers`: Claude Code and Codex.
- `authEnv`: extra host environment-variable names forwarded for any harness.
  For stdio MCP servers, `env` maps each MCP variable name to a host
  environment-variable name; never put a literal secret in `harness.json`.
- `config`: Codex TOML overrides or an opencode `opencode.json` object.
- `agent`: opencode only. `extraArgs`: all seven.
- Manifest-level: `model`, `version` (baked as build-arg `CLI_VERSION` + recorded provenance), and `allowHosts` (model/auth egress for `network: model-apis`).
- Prefer **pinning** plugin/CLI versions (the manifest `version`, and a `#tag` on
  marketplace URLs) for reproducibility.

> Legacy note: the built-in adapters (`antigravity`, `claude-code`, `codex`, `grok`,
> `kimicode`, `musecode`, `opencode`) are still registered in code via `registry.set(...)` in
> [`src/adapters/registry.ts`](https://github.com/Legoless/metabench/blob/main/src/adapters/registry.ts),
> and `getAdapter` checks that code registry before falling
> back to bundles. You generally do **not** add new variants there anymore — author a
> `harness.json` bundle instead (no rebuild, and it lives outside the repo if you want).

## Model selection (optional — select or use the default)

`model = --model (CLI) ?? METABENCH_<TYPE>_MODEL ?? harness.json "model"`, where `<TYPE>`
is the profile's base CLI (`ANTIGRAVITY`, `CLAUDE`, `CODEX`, `GROK`, `KIMICODE`, `MUSECODE`, `OPENCODE`), so the env
var applies to named variants such as `claude-code-omc` too. claude-code
and opencode report their model in the stream (recorded either way); **codex emits no
model in its `exec` stream**, so a codex run records the model only when you select one —
otherwise `harness.model` is `<unknown>` and `computed_cost_usd` is absent (the report's
⚠ lint flags it). Pin when you need cross-run cost/identity; otherwise the harness
default just works. For Kimi Code, the selected profile or run model becomes
`KIMI_MODEL_NAME`; USD cost remains unavailable unless the endpoint exposes a
machine-readable total. Muse Code never reports USD; reports price its tokens from
Meta's published rates; the subscription-only `muse-wonder-full-1.0` uses Muse
Wonder's API rates as an API-equivalent estimate. Antigravity reports no USD either;
`gemini-4-argon` is priced at Google's API rate as an API-equivalent estimate.

## Container image (only when a benchmark uses `network`/`sandbox`, or any real run)

Real harnesses run the CLI layered onto the benchmark's agent-stage image. Pin it for
reproducibility: the manifest `version` (build-arg `CLI_VERSION`) or
`METABENCH_{ANTIGRAVITY,CLAUDE,CODEX,GROK,KIMICODE,MUSECODE,OPENCODE}_HARNESS_VERSION`. Grok installs a
native binary from `x.ai/cli` (not npm) and checks an in-repo sha256 before
running it (the pin is a placeholder until that digest is filled in); Muse Code installs a native binary from
Meta's release manifest and verifies its sha256; Antigravity installs Google's
native `agy` tarball and verifies its sha512.

## Steps

1. Decide **env** (tweak the bare harness) vs **bundle** (a distinct, reusable, reportable
   variant). Most named variants want a bundle.
2. Pick the base `--type` (antigravity / claude-code / codex / grok / kimicode / musecode / opencode) and fill the root settings needed.
3. Scaffold with `metabench harness create` or hand-author `harness.json` (under
   `.metabench/harnesses/<name>/` for a personal one, or, in a metabench clone,
   `harnesses/<name>/` to ship it as a bundled harness).
4. Provide auth: for `codex`, `grok`, and `musecode`, a standard file-backed login wins over API keys
   in the shell/caller `.env` (env tokens are fallback only). Other CLIs still prefer
   explicit environment values, then their standard credential file. Kimi requires
   `KIMI_MODEL_API_KEY` and rejects the subscription-backed `api.kimi.com` endpoint.
   Antigravity reads `METABENCH_ANTIGRAVITY_OAUTH_TOKEN` first, then its token file.
5. **Verify:**
   ```
   metabench harness list                         # your variant appears with its model
   metabench harness validate <name>              # static profile checks
   metabench run --harness <name> --benchmark examples/sha256-node
   ```
   Check the run transcript's `system/init` event lists the loaded slash commands/skills,
   and that `result.harness.plugins` records the resolved plugin set + versions + skills.

## Known limits

- Real harnesses run from a throwaway image containing `/workspace`; the only host mount
  added for the CLI is its disposable config home. Restricted network modes add the
  allowlisting proxy on top of that filesystem boundary.
- Plugin/MCP-augmented harnesses inside the container may need additional OS packages in
  the harness image if native dependencies are required.
- Kimi subscription access is for interactive use and cannot back scripted benchmark
  batches; configure an automation-permitted API or local deployment instead.
- Muse Code's subscription-only `muse-wonder-full-1.0` needs the subscription-bound key
  a Linux `muse login` stores in `auth.json`: supply that file via
  `METABENCH_MUSECODE_HOME` or its `providers.meta.api_key` as `META_API_KEY` (a macOS
  login keeps the secret in the Keychain, so its `auth.json` is ignored).
- `metabench harness create` scaffolds only the seven built-in CLI types; a fully custom
  CLI is a hand-authored `type: "custom"` bundle (create-custom-harness skill).
