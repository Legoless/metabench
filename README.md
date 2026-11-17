# Metabench

Metabench compares AI coding harnesses and the models behind them. It runs each
harness against a coding task in Docker, grades the output in an isolated judge
container, and records:

- **Completion** — normalized correctness from `0.0` to `1.0`.
- **Score** — an optional benchmark-specific metric.
- **Cost** — wall-clock time, plus token and USD usage when available.

![Cost versus completion and score charts](.github/readme/cost-tradeoffs.jpg)

Built-in profiles support Antigravity CLI (`agy`), Claude Code, Codex, Cursor,
DeepSeek Harness (`dsh`), Grok, Kimi Code, Muse Code, and OpenCode (through
OpenRouter). `claude-code-omc` is Claude Code with the oh-my-claudecode plugin.
Custom harness bundles are supported too.

## Requirements

- Node.js 24 or newer
- A running Docker daemon
- Credentials for the harness you want to run

Codex, Grok, and Muse Code prefer their standard credential file
(`~/.codex/auth.json`, `~/.grok/auth.json`, `~/.config/muse/auth.json`) over
API-key environment variables. Other harnesses check exported environment
variables, then `.env` in the current directory, then the harness CLI's standard
credential file. Cursor needs `CURSOR_API_KEY`. DeepSeek Harness and the
built-in OpenCode profile use `OPENROUTER_API_KEY`. Muse Code otherwise uses
`META_API_KEY`. Antigravity uses its OAuth token file
(`~/.gemini/antigravity-cli/antigravity-oauth-token`) or that file's JSON in
`METABENCH_ANTIGRAVITY_OAUTH_TOKEN`. See [.env.example](.env.example).

## Install

```sh
git clone https://github.com/Legoless/metabench
cd metabench
npm install
npm run build
npm link
```

`npm link` adds `metabench` to your `PATH`. Without it, replace `metabench` in
the examples with `node bin/metabench.js`.

## Try it without spending tokens

The test-only `echo` harness copies a benchmark's reference solution, so it
checks your Docker setup and the judge at zero cost:

```sh
METABENCH_TEST_ECHO_ADAPTER=1 metabench run --harness echo --benchmark examples/sha256-node
```

## Run a benchmark

```sh
metabench harness list
metabench benchmark list

metabench run --harness codex --benchmark examples/sha256-node
```

Browse tasks interactively with `metabench benchmark view`.

![Interactive benchmark browser](.github/readme/benchmark-browser.jpg)

Profiles may supply a default model; use `--model <model>` to override it.

DeepSeek Harness is shipped as the `deepseek` custom bundle, with the pinned
`@deepseek-ai/dsh` developer preview. It defaults to DeepSeek Flash V4.1 through
OpenRouter at max reasoning effort. Run the same model through either harness:

```sh
# DeepSeek's own dsh harness
metabench run --harness deepseek --benchmark examples/sha256-node

# OpenCode with DeepSeek Flash V4.1 at max reasoning effort
metabench run --harness opencode --benchmark examples/sha256-node \
  --model openrouter/deepseek/deepseek-v4.1-flash
```

The official DeepSeek API id through OpenCode is `deepseek/deepseek-flash`
(DeepSeek V4.1 Flash). The built-in OpenCode profile still routes the OpenRouter
id above. A profile that lists `api.deepseek.com` and sets `DEEPSEEK_API_KEY`
uses the official API.

The `deepseek` bundle accepts OpenRouter models through `--model`; it does not
use `DEEPSEEK_API_KEY`. Its CLI does not report USD cost. With complete token
capture, reports calculate comparable cost using the versioned DeepSeek
off-peak reference prices, separately from the actual OpenRouter bill.

Muse Code (`musecode`) runs Meta's native `muse` CLI with `muse-wonder-1.0` at
high reasoning effort, with `--contributor-mode off` to retain the requested
checkpoint. Muse Wonder Full (`muse-wonder-full-1.0`) is available
only with a Muse Code subscription. A `muse login` on Linux stores a
subscription-bound Model API key in `~/.config/muse/auth.json`: point
`METABENCH_MUSECODE_HOME` at that directory, or set `META_API_KEY` to its
`providers.meta.api_key`. A macOS login keeps its secret in the Keychain, and
Metabench ignores that credential-less `auth.json`.

```sh
metabench run --harness musecode --benchmark examples/sha256-node \
  --model muse-wonder-full-1.0
```

Muse Code does not report USD cost. With complete token capture, reports price
its tokens from Meta's published per-token rates. Muse Wonder Full has no
per-token price, so its API-equivalent estimate uses Muse Wonder's API rates.
The pinned CLI can omit usage logs for skill-reminder agents. Metabench retains
the captured counts, marks those runs `usage_complete: false`, and excludes
their token and cost values from comparable summary statistics.

Antigravity (`antigravity`) runs Google's native `agy` CLI with
`gemini-4-argon` at high effort on your Antigravity subscription. Log in once
with `agy`; Metabench copies only the token file into a disposable home. For
cloud workers, which receive only the env file, put the token file's JSON in
`METABENCH_ANTIGRAVITY_OAUTH_TOKEN`. agy reports no USD cost: with complete
token capture, reports price Argon at Google's API rate as an API-equivalent
estimate.

```sh
metabench run --harness antigravity --benchmark examples/sha256-node
```

**Real harness runs spend paid model tokens.** The built-in profiles use high
reasoning effort (`max` for Claude Code, `ultra` for Codex), and `run --all`
expands to every harness × every benchmark. Preview the matrix with
`run --dry-run` first.

Results are written under `results/`. Each repeat produces a `run.json` with
provenance and cost, plus a `judge.json` with completion and any optional score
or duration. Declared harness files are copied to `<repeat>/output/`. The judge
container's workspace is copied to `<repeat>/judge/`.

## Run on cloud VMs

`metabench cloud run` creates one DigitalOcean Droplet per benchmark, copies
this checkout onto it, and runs Metabench there. The shipped profile
(`clouds/digitalocean.json`) sets the region, image, project, and machine
sizes. Put your account settings in `.metabench/clouds/digitalocean.json`
(gitignored), or in `~/.metabench/clouds/digitalocean.json`:

```json
{
  "context": "your-doctl-context",
  "sshKey": "your-ssh-key-fingerprint",
  "identityFile": "~/.ssh/your_key"
}
```

`context` is the `doctl` context. `sshKey` is the fingerprint of a key already
on that account. `identityFile` is the matching private key on this machine.
The same values can come from `DIGITALOCEAN_CONTEXT`, `METABENCH_CLOUD_SSH_KEY`,
and `METABENCH_SSH_IDENTITY`.

```sh
metabench cloud run --dry-run --benchmark examples/sha256-node --harness codex
metabench cloud run --benchmark examples/sha256-node --harness codex
metabench cloud run --all --judge local
metabench grade results
```

`--dry-run` prints the plan and does not create machines. `--judge cloud` (the
default) grades on the Droplet. `--judge local` saves the harness output and
grades it in Docker on this machine; `metabench grade` finishes that later.
`resources.class: "heavy"` selects the larger size. A benchmark without
`resources` uses the standard size.

Results are fetched into `results/cloud/<run-id>/`. To inspect or recover a
run after the coordinator exits, use the run ID printed by `cloud run`:

```sh
metabench cloud list
metabench cloud list mb...
metabench cloud fetch mb... --wait 30 --judge local --destroy
metabench cloud destroy mb...
```

`cloud list` groups machines by run; supplying a run ID also probes each
worker's state. `cloud fetch` safely re-fetches finished results, with `--wait`
polling running workers for up to that many minutes (default 0). Use
`--judge local` to grade deferred outputs in local Docker. `--destroy` removes
the run's resources once every started worker is finished and fetched.
Fetch allows this machine's current public IPv4 `/32` in the run's SSH firewall
by default; `--no-allow-my-ip` disables that update.

During `cloud run`, SIGINT cancels the fleet and deletes its resources;
SIGTERM detaches and leaves workers running for recovery. Normal cleanup waits
until all started workers are finished and fetched. A failed download or an
uncertain worker state preserves the fleet for `cloud fetch`; `cloud destroy`
explicitly deletes any remaining machines, firewall, and tag.

Use `cloud run --bench-repo <path>` to sync a separate benchmark checkout and
run from it, discovering its `benchmarks/` and `.metabench/harnesses/`.
The env file is still selected via `--env-file`, `METABENCH_ENV_FILE`, or `.env`
in the caller's current directory, in that order. With `--bench-repo`,
`--bench-setup <cmd>` runs a shell command on each VM before the benchmark run
(for example, building a base image), and repeatable `--bench-exclude <pattern>`
adds root-anchored rsync exclusions for that checkout.

## Compare results

```sh
metabench report merge results --out results/report
metabench report view results/report
```

The viewer derives per-harness summaries, task matrices, and cost-versus-quality
charts from the raw results. `run --dry-run` writes a `plan.json` with the
intended matrix and historical per-repeat rates; `metabench report consumption`
then shows planned vs actual spend by UTC week or hour. Each live run snapshots
the completing harness as soon as it finishes, before the judge, so weekly usage
is that harness's period delta.

Put `--json` before any command for parseable output, for example
`metabench --json benchmark list`.

## Isolation

The harness solves in **Room A**, without the judge folder or fixtures.
**Room B** starts from clean scaffolding and grades the declared output files,
or the full workspace when a benchmark explicitly opts in. It has no harness
CLI or network access by default.

Metabench places supported credentials in disposable harness homes or protected
temporary environment files. Isolation reduces risk; it does not make
credentials secret. Use dedicated, revocable, least-privilege credentials.

See [SECURITY.md](SECURITY.md) for the trust model and
[HARNESS_DOCKER.md](HARNESS_DOCKER.md) for container details.

## Add benchmarks and harnesses

Project-local additions live under `.metabench/`; user-wide additions live under
`~/.metabench/`. Install the bundled Claude Code authoring skills and validate
new benchmarks with:

```sh
metabench benchmark install-skill
metabench harness install-skill
metabench benchmark validate <suite>/<task>
```

Built-in examples live in [benchmarks/](benchmarks/) and
[harnesses/](harnesses/).

## Testing

```sh
npm test
```

The suite needs a running Docker daemon (it pulls `node:22-slim` automatically),
plus `swift`, `python3`, and `git` on your `PATH`.

## Contributing and issues

Contributions are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) for development
setup, verification, and pull-request guidelines. Report bugs and request
features in [GitHub issues](https://github.com/Legoless/metabench/issues).

## Security

Report vulnerabilities privately as described in [SECURITY.md](SECURITY.md), not
in a public issue.

## License

Metabench's code is MIT. The XMRig-derived CryptoNight vectors in the `coingen`
benchmarks are GPL-3.0-or-later. See [LICENSE](LICENSE) and
[THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
