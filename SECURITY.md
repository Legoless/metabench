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

- It runs **AI-agent CLIs** (Claude Code, Codex, OpenCode, or a custom harness)
  that generate and execute arbitrary code while solving a task.
- It builds and runs **benchmark code** — including third-party solutions and
  fixtures — and grades the agent's output.

The isolation boundary is **Docker**. The agent stage and the grading stage each
run in per-repeat containers; the grading container defaults to
`--network=none` (`judge.sandbox`), and a benchmark can further restrict agent
egress with `network: { mode: "model-apis" }` (allowlisting proxy) or
`network: { mode: "none" }`.

Docker provides isolation, **not** a hardened sandbox against a determined
container escape. Treat every benchmark and harness you run as untrusted:

- Run Metabench on a machine (or throwaway VM) you are willing to expose to the
  code under test; avoid running unreviewed benchmarks on sensitive hosts.
- Only add benchmarks and harnesses from sources you trust — a benchmark's
  `judge.command` and `Dockerfile` run with your Docker daemon's privileges.
- Keep Docker and base images up to date.

## Credentials

Metabench needs your agent CLI's credentials to drive the harness, and handles
them narrowly:

- It copies **only** the CLI's standard credential file into an isolated,
  per-harness home with mode `0600` — never your host settings, plugins, or
  shell history — and forwards auth to containers through a temporary
  mode-`0600` `--env-file` (kept out of `docker run` argv), with login tokens
  passed over stdin.
- Real secrets belong in a local, git-ignored `.env` (see `.env.example`). Never
  commit real credentials. The repository tracks only the empty `.env.example`
  template.
- Results (`run.json`, `judge.json`, transcripts) record token counts and cost,
  never your auth material.

## Supported versions

Metabench is pre-1.0; security fixes are applied to the `main` branch. Pin a
commit if you need a stable reference.
