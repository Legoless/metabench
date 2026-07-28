---
name: create-benchmark
description: >
  Scaffolds a new Metabench benchmark under benchmarks/<suite>/<task>/. Use when
  adding a benchmark/task, wiring deterministic completion or score grading,
  or porting a task to a new toolchain. Covers the manifest schema, the
  single judge shell contract, the Docker isolation model,
  network/sandbox policy, and validation. Source of truth: src/benchmarks/manifest.ts
  and CLAUDE.md (Shell contracts / Isolation).
---

# Create a Metabench benchmark

A benchmark runs a harness against a coding task, then **independently** grades
completion and an optional deterministic score. The agent's code must never run
where it can read grading fixtures — that's enforced by the Docker isolation split.

Read first: `CLAUDE.md` sections **Shell contracts** and **Isolation (anti-cheat)**,
and the Zod schema in `src/benchmarks/manifest.ts` (the authoritative field list).

## 1. Pick the closest template and copy it

Copy a working benchmark dir and edit — never start from scratch:

| Need | Copy from |
|---|---|
| Simplest, single-language, fixtures-compare | `benchmarks/examples/sha256-node` (also `-ruby`, `-python`) |
| Swift package benchmark with fixtures | `benchmarks/coingen/cn1` |
| Source the workspace from a **git repo** (history stripped) | `benchmarks/deepswe/anko-default-function-arguments` |

```bash
cp -R benchmarks/examples/sha256-node benchmarks/<suite>/<task>
```
If the suite is new, add `benchmarks/<suite>/suite.json` (copy `benchmarks/examples/suite.json`)
and `benchmarks/<suite>/_shared/parity-fixtures.json`.

## 2. Files in a benchmark dir (what each does)

- `benchmark.json` — the manifest (see §3).
- `prompt.md` or `prompt_source` — the task the agent solves. Local prompts should
  specify the exact CLI/contract the agent's `solve` implements. Do **not** copy
  runtime completion-contract boilerplate into authored prompts; Metabench appends
  it at run time.
- `Dockerfile` — the base image/toolchain needed by `judge/run.sh`; keep it to a
  single `FROM` when the base already has everything. Metabench owns
  `/workspace`, `/benchmark`, `/_shared`, and `/out` setup.
- `workspace/build.sh` — the agent's **starting** workspace (a STUB that
  the agent replaces). It must produce an executable `./solve`.
- `judge/run.sh` — mandatory single judge script: builds/runs the agent output and grades it.
- `<suite>/_shared/parity-fixtures.json` — curated input→`expected_hex` vectors,
  grouped by key. Shared across the suite's tasks.

That list is exhaustive: a benchmark root may contain **only** `benchmark.json`
and the files/dirs its manifest references (`prompt.md`, `Dockerfile`, `judge/`,
`workspace/`, snapshot/mount/judge.command paths). `metabench benchmark validate`
errors on any other root entry (`.DS_Store`, scratch notes, leftover tooling) —
keep them out of the task dir.

## 3. Manifest (`benchmark.json`) — key fields

```jsonc
{
  "suite": "<suite>",
  "id": "<task>",
  "title": "...",
  "description": "What this benchmark tests.",
  "language": "node",
  "output": {
    "files": ["solve" /* the file(s) the agent produces that are graded */]
  },
  "network": {
    "mode": "model-apis"
  }
}
```
- Docker is required and uses `Dockerfile`; add `docker` only for non-default
  image, target, mount, run-arg, or build-time preparation behavior. For a
  filesystem-workspace dependency warmup, set only the command in
  `docker.prepare`; Metabench supplies the read-only `/workspace` build mount and
  working directory. Remove temporary build artifacts in the command so they do
  not inflate the cached image layer.
- Omit `prompt` when the prompt file is `prompt.md`; set `prompt` only for a
  non-default local prompt file, or use `prompt_source` (§7).
- Omit `workspace` when the starting workspace is `workspace/`; set
  `workspace.path` for a non-default local directory, or use
  `workspace.type="git"` (§7).
- Omit `judge` when the judge command is the default `judge/run.sh`; it receives
  the assembled grading workspace as `$METABENCH_WORKSPACE`.
- Declare `network.mode: "model-apis"` for public benchmarks (§8); it is also
  the safe default when omitted. Optional: `agent.timeout` (agent-phase timeout
  in seconds; default 1800, maximum 2147483), `judge.timeout` (grading-stage
  timeout, same maximum), `workspace.type="git"` (§7),
  `output.includeWorkspace`, custom `judge.command`
  wrappers that still invoke `judge/run.sh`, and `judge.sandbox: false` when
  grading legitimately needs egress. All optional fields and defaults are in
  `src/benchmarks/manifest.ts` — read it rather than guessing.

## 4. Shell contracts (enforced: exit 0 = clean; else the stage fails)

The `judge.command` writes the test JSON to `$METABENCH_OUT`:
- **Test JSON:** `{completion, score?, duration?}` — `completion` is a required 0.0–1.0 fraction (1.0 = perfect, 0.0 = total failure), the sole correctness signal; `passed`/`failed`/`total`/`failures` are no longer part of the contract.
- Every benchmark must include an executable `judge/run.sh`; `metabench validate`
  fails without it.
- If `language` is set to a concrete code stack (Swift, Go, Ruby,
  Node/JavaScript, etc.), keep judge helper code in that stack. `metabench validate`
  rejects obvious Python judge helpers for those non-Python code stacks. Omit
  `language` for stack-neutral tasks where any judge implementation is acceptable.

Env handed to the judge (see the copied scripts): `METABENCH_OUT` (write the test JSON
here), `METABENCH_WORKSPACE` (the assembled grading workspace at `/workspace`), and
`METABENCH_INPUTS` (the committed fixtures). The judge folder is at `/benchmark` (the
working dir); the suite `_shared/` at `/_shared`. There is **no separate respond
stage** — the single `judge.command` builds/runs the agent's output AND grades it.

## 5. Isolation (the local trust-boundary invariants — do not break)

- The **agent** never mounts `/benchmark`, so Room A cannot read the judge or
  fixtures through the local filesystem boundary.
- **Grading** copies ONLY the agent's declared `output.files` into clean benchmark
  scaffolding (or the whole agent workspace when `output.includeWorkspace` is true), then
  copies that workspace into the judge image and runs the single `judge.command` over it.
  `judge.sandbox` (default true) runs the judge with `--network=none`. The judge folder +
  committed fixtures come from `/benchmark` (never the agent). The judge DOES execute the
  agent's untrusted output, so keep the default sandbox unless grading needs egress.

Committed fixtures are public data, not secrets. Keep the default
`network.mode: "model-apis"` so Room A cannot directly fetch the public repository.
If cases must remain secret, keep them outside the public repository and inject
them only during grading.

## 6. Correctness — fixtures-compare

The `judge.command` builds/runs the agent's `output.files` over the
`$METABENCH_INPUTS` fixtures and compares the results to the expected values,
emitting the test JSON.

## 7. Prompt and workspace sources (optional)

Prompt source:
- `prompt` defaults to `prompt.md`; set it only for a different committed
  Markdown prompt in the benchmark dir.
- `prompt_source`: currently supports GitHub issues:
  `{ "type": "github_issue", "url": "https://github.com/owner/repo/issues/123",
  "snapshot_file": "issue-snapshot.json" }`.
  With `snapshot_file`, validation/runs use the committed rendered issue prompt
  without network. Without it, Metabench fetches the issue through the GitHub API
  at manifest load and records the rendered prompt digest in results.

Workspace source:

- `workspace`: object describing the starting workspace. Omit it for
  `{ "type": "filesystem", "path": "workspace" }`.
- `workspace.type="filesystem"`: read `workspace.path` relative to
  `benchmark.json`.
- `workspace.type="git"`: clone `source`, checkout optional `ref`, **erase
  history** (`strip` default / `squash` / `keep`). For repos whose upstream
  history holds the answer, clone from a **local mirror** with a pinned `ref`.

## 8. Network / sandbox (optional)

`network` controls the AGENT's egress (`model-apis` default / `open` / `none`) via a
restricted container gateway. Real harnesses are containerized regardless. See AGENTS.md
**Agent network control**. Bundled benchmarks explicitly declare `model-apis`; use
`open` only when unrestricted egress is part of the benchmark contract.

## 9. Validate (always do this)

```bash
npm run build
test -x benchmarks/<suite>/<task>/judge/run.sh
node bin/metabench.js benchmark validate <suite>/<task>
# optional: also prove the benchmark Docker image builds (requires Docker)
node bin/metabench.js benchmark validate <suite>/<task> --build
```
Run the smallest direct judge check that proves both a correct output and a
representative failure are scored as expected.

## Constraints

- Benchmarks must **not** import from `src/` — shell contract only.
- Swift solutions must be Linux-portable (judges run on `swift:6.1-jammy`); guard
  platform APIs with `#if canImport(Glibc)/(Darwin)`.
- Build-artifact dirs are auto-ignored (`src/runner/ignore.ts`); add a basename there
  if your toolchain emits a new one.
- No core changes needed — a new folder under `benchmarks/<suite>/<task>/` is enough.
