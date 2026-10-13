# Security Policy

## Reporting a vulnerability

Please report security issues **privately** — do not open a public issue for a
suspected vulnerability.

- Preferred: open a private advisory via **GitHub Security Advisories** on
  `Legoless/metabench` ("Report a vulnerability").

You can expect an initial response within a few business days. Please give us a
reasonable window to ship a fix before any public disclosure.

## Trust model — read before running

Metabench is a test harness whose whole purpose is to **execute untrusted code**:

- It runs **AI-agent CLIs** (Antigravity, Claude Code, Codex, Cursor, Grok, Kimi
  Code, Muse Code, OpenCode, or a custom harness) that generate and execute
  arbitrary code while solving a task.
- It builds and runs **benchmark code** — including third-party solutions and
  fixtures — and grades the agent's output.

The isolation boundary is **Docker**. The agent stage and the grading stage each
run in per-repeat containers; the grading container defaults to
`--network=none` (`judge.sandbox`). Agent egress defaults to
`network: { mode: "model-apis" }`, a proxy that allowlists the harness's model
and auth hosts; `"none"` restricts it further and `"open"` removes the proxy.

The proxy filters by CONNECT hostname only. It does not inspect TLS or the SNI
server name, so an allowlisted host on a shared CDN can front other origins on
that CDN. Treat it as a guard against accidental egress, not an exfiltration
barrier.

Bundled benchmark fixtures, including expected answers, are public: they ship in
the git repository and in the npm package, and hostname-only egress filtering
does not keep them from an agent. Cases that must stay secret belong outside the
repository and the package, injected only during grading.

Built-in plugin, marketplace, MCP, and login setup also runs inside the composed
harness image with only a Metabench-owned disposable CLI home mounted. It does
not run third-party extension code against the host filesystem or ambient host
environment. Extensions still run with the harness credentials and must be
treated as trusted code.

Docker provides isolation, **not** a hardened sandbox against a determined
container escape. Treat every benchmark and harness you run as untrusted:

- Run Metabench on a machine (or throwaway VM) you are willing to expose to the
  code under test; avoid running unreviewed benchmarks on sensitive hosts.
- Only add benchmarks and harnesses from sources you trust — a benchmark's
  `judge.command` and `Dockerfile` run with your Docker daemon's privileges.
- Benchmark manifests (`docker.mounts`, `docker.run_args`, workspace git
  `source`/`ref`) and harness bundles (`envFile`, `skills` paths) are
  host-privileged configuration: they can reach host paths and pass Docker
  flags. Review them like code.
- Keep Docker and base images up to date.

## Credentials

Metabench needs your agent CLI's credentials to drive the harness. Its controls
reduce accidental exposure; they do not make credentials inaccessible to the
agent process:

- Each repeat uses a disposable credential/config home. Metabench copies only
  the required standard credential artifact into it with mode `0600`, and
  forwards explicit auth through a temporary mode-`0600` `--env-file` rather
  than command-line arguments. Kimi Code is env-only: Metabench forwards
  `KIMI_MODEL_API_KEY` through that protected file and refuses subscription/OAuth
  credentials and the subscription-backed `api.kimi.com` endpoint. Muse Code
  copies only a file-backed `auth.json` into an isolated XDG config home; when
  one is present, `META_API_KEY` is neither forwarded nor inherited from the
  host shell. Antigravity copies only its OAuth token file (or writes
  `METABENCH_ANTIGRAVITY_OAUTH_TOKEN` there) into a writable disposable home;
  that variable is never forwarded, and agy's own log, which names the account,
  stays in that home.
- MCP configuration accepts environment-variable references rather than literal
  secret values; referenced values use the same temporary env-file path.
  Secret-looking literal Codex config overrides are rejected.
- Before writing persisted outputs, Metabench redacts exact matches for known
  secret values, including file content, entry names, symlink targets, and
  returned report objects. This is best-effort: transformed, encoded,
  reconstructed-from-fragments, or otherwise derived values are not guaranteed
  to be removed.
- Credential values that require raw file/path scrubbing must be at least 12
  UTF-8 bytes and not numeric or trivially common; shorter values are rejected
  before launch because safely replacing them would corrupt ordinary artifacts.
  Credentials embedded in supported base-URL userinfo or secret-like query
  parameters are registered for the same redaction checks.
- Named setup, workspace-copy, and agent containers plus throwaway workspace
  images use checked removal. Timeout paths also explicitly reap judge
  containers. A harness run cannot report a clean exit when its checked cleanup
  cannot be confirmed.
- Real secrets belong in a local, git-ignored `.env` (see `.env.example`). Never
  commit real credentials. The repository tracks only the empty `.env.example`
  template.
- Always use dedicated, revocable, least-privilege credentials for benchmark
  runs, not personal or production credentials. For a stronger secrecy
  boundary, use an external credential broker that keeps the reusable secret
  outside the agent and issues only scoped, short-lived access.

## Supported versions

Metabench is pre-1.0; security fixes are applied to the `main` branch. Pin a
commit if you need a stable reference.
