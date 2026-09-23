---
name: create-benchmark
description: >
  Scaffolds a new Metabench benchmark under benchmarks/<suite>/<task>/ in a
  metabench clone, or .metabench/benchmarks/<suite>/<task>/ in any project. Use when
  adding a benchmark/task, wiring deterministic completion or score grading,
  or porting a task to a new toolchain. Covers the manifest schema, the
  single judge shell contract, the Docker isolation model,
  network/sandbox policy, and validation. Source of truth:
  https://github.com/Legoless/metabench/blob/main/src/benchmarks/manifest.ts
  and https://github.com/Legoless/metabench/blob/main/AGENTS.md (Shell Contracts /
  Isolation).
---

# Create a Metabench benchmark

A benchmark runs a harness against a coding task, then **independently** grades
completion and an optional deterministic score. The agent's code must never run
where it can read grading fixtures — that's enforced by the Docker isolation split.

Read first: the **Shell Contracts** and **Isolation** sections of
[AGENTS.md](https://github.com/Legoless/metabench/blob/main/AGENTS.md), and the Zod
schema in
[`src/benchmarks/manifest.ts`](https://github.com/Legoless/metabench/blob/main/src/benchmarks/manifest.ts)
(the authoritative field list).

## 1. Pick the closest template and copy it

Copy a working benchmark dir and edit — never start from scratch:

| Need | Copy from |
|---|---|
| Simplest, single-language, fixtures-compare | `benchmarks/examples/sha256-node` (also `-ruby`, `-python`) |
| Swift package benchmark with fixtures | `benchmarks/coingen/cn1` |
| Source the workspace from a **git repo** (history stripped) | `benchmarks/deepswe/anko-default-function-arguments` |

```bash
# in a metabench clone
cp -R benchmarks/examples/sha256-node benchmarks/<suite>/<task>
# in any other project (npm install): benchmarks live under .metabench/benchmarks/
mkdir -p .metabench/benchmarks/<suite>
cp -R "$(npm root -g)/metabench/benchmarks/examples/sha256-node" .metabench/benchmarks/<suite>/<task>
```
If the suite is new, add `<suite>/suite.json` (copy `benchmarks/examples/suite.json`).
Then set `suite` and `id` in the copied `benchmark.json` to match the directory.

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
- `judge/fixtures.json` — curated input→`expected*` vectors the judge grades against.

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
    "files": ["build.sh" /* the file(s) the agent produces that are graded */]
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
  not inflate the cached image layer. Make it idempotent (e.g. `mkdir -p`, no bare
  `git clone` into a fixed path): when the agent runs as a non-root uid it runs a
  second time with `HOME=/tmp` so the agent shares the warmed caches.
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
  [`src/benchmarks/manifest.ts`](https://github.com/Legoless/metabench/blob/main/src/benchmarks/manifest.ts)
  — read it rather than guessing.

## 4. Shell contracts (enforced: exit 0 = clean; else the stage fails)

The `judge.command` writes the test JSON to `$METABENCH_OUT`:
- **Test JSON:** `{completion, score?, duration?}` — `completion` is a required 0.0–1.0 fraction (1.0 = perfect, 0.0 = total failure), the sole correctness signal; `passed`/`failed`/`total`/`failures` are no longer part of the contract.
- Every benchmark must include an executable `judge/run.sh`; `metabench benchmark validate`
  fails without it.
- If `language` is set to a concrete code stack (Swift, Go, Ruby,
  Node/JavaScript, etc.), keep judge helper code in that stack. `metabench benchmark validate`
  rejects obvious Python judge helpers for those non-Python code stacks. Omit
  `language` for stack-neutral tasks where any judge implementation is acceptable.

Env handed to the judge (see the copied scripts): `METABENCH_OUT` (write the test JSON
here), `METABENCH_WORKSPACE` (the assembled grading workspace at `/workspace`), and
`METABENCH_INPUTS` (an **answers-stripped** copy of the fixtures — every `expected*`
key removed). The judge folder is at `/benchmark` (the working dir); the suite
`_shared/` at `/_shared`. There is **no separate respond stage** — the single
`judge.command` builds/runs the agent's output AND grades it.

**Never assign `METABENCH_INPUTS` yourself.** The judge container executes the
agent's code, so metabench masks the answers out of that variable for you;
re-pointing it at `judge/fixtures.json` hands the answer key to the agent's own
program, which then scores 1.0 without computing anything. Read the full fixtures
from `/benchmark` in the grading step only. `metabench benchmark validate` errors
on any `METABENCH_INPUTS=` assignment in `judge/*.sh`.

### Judges must be deterministic

`completion` (and `score`, if you emit one) must be a pure function of the agent's
output files plus the committed fixtures. Do not let the verdict depend on:

- wall-clock time, or a timeout tight enough that a slow host could trip it
- host CPU speed, core count, or load
- the network (grading runs `--network=none` by default — keep it that way)
- locale, timezone, or encoding defaults
- filesystem or hash-map iteration order (sort before you compare)
- randomness, thread scheduling, or interleaving

`duration` is reported for information only — never feed it into `completion` or
`score`. A stage timeout is a crash guard, so give it orders of magnitude of
headroom (the bundled judges use 300s for work that takes milliseconds). If your
benchmark really does measure speed, normalise against a reference workload timed
in the same container in the same run, never against an absolute number.

A wobbling judge reports its own noise as the agent's variance across `--repeats`,
which is nearly impossible to spot from the outside. Prove yours does not:

```bash
metabench run --harness <h> --benchmark <suite>/<task> --verify-judge
```

It grades every repeat twice over the same agent output and aborts if the two
verdicts differ.

## 5. Isolation (the local trust-boundary invariants — do not break)

- The **agent** never mounts `/benchmark`, so Room A cannot read the judge or
  fixtures through the local filesystem boundary.
- **Grading** copies ONLY the agent's declared `output.files` into clean benchmark
  scaffolding (or the whole agent workspace when `output.includeWorkspace` is true), then
  copies that workspace into the judge image and runs the single `judge.command` over it.
  `judge.sandbox` (default true) runs the judge with `--network=none`. The judge folder +
  committed fixtures come from `/benchmark` (never the agent). The judge DOES execute the
  agent's untrusted output, so keep the default sandbox unless grading needs egress.

Committed fixtures are public data, not secrets: bundled ones ship in git and in
the npm package. Keep the default `network.mode: "model-apis"` to block direct
non-model egress, but it filters by hostname only (no TLS/SNI inspection), so it
is not a secrecy boundary. If cases must remain secret, keep them outside the
public repository and package and inject them only during grading.

## 6. Correctness — fixtures-compare

The `judge.command` builds/runs the agent's `output.files` over the
`$METABENCH_INPUTS` fixtures (inputs only — the `expected*` values are stripped
out, because that container executes the agent's code), then compares the
results against the FULL fixtures read from `/benchmark` in the grading step,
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
restricted container gateway. Real harnesses are containerized regardless. See the
**Agent Network Control** section of
[AGENTS.md](https://github.com/Legoless/metabench/blob/main/AGENTS.md). Bundled
benchmarks explicitly declare `model-apis`; use
`open` only when unrestricted egress is part of the benchmark contract.

## 9. Validate (always do this)

```bash
test -x <task dir>/judge/run.sh
metabench benchmark validate <suite>/<task>
# optional: also prove the benchmark Docker image builds (requires Docker)
metabench benchmark validate <suite>/<task> --build
```

Run the smallest direct judge check that proves both a correct output and a
representative failure are scored as expected.

Add `judge/reference/` — the declared `output.files` of a known-good solution,
trusted and Room B only, never visible to the agent. It lets the `echo` harness
prove the 1.0 ceiling is actually reachable at zero cost, and it gives the
determinism check something to grade. A judge that has never scored a known-good
solution is a silent floor on every harness's result:

```bash
METABENCH_TEST_ECHO_ADAPTER=1 metabench run \
  --harness echo --benchmark <suite>/<task> --verify-judge
```

`--verify-judge` grades every repeat twice over the same output and aborts if the
two verdicts differ. Run it whenever you author or change a judge.

## Constraints

- Benchmarks must **not** import from `src/` — shell contract only.
- Swift solutions must be Linux-portable (judges run on `swift:6.1-jammy`); guard
  platform APIs with `#if canImport(Glibc)/(Darwin)`.
- Build-artifact dirs are auto-ignored (`src/runner/ignore.ts`); in a metabench clone,
  add a basename there if your toolchain emits a new one.
- No core changes needed — a new folder under `benchmarks/<suite>/<task>/` (clone) or
  `.metabench/benchmarks/<suite>/<task>/` (any project) is enough.
