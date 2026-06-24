---
name: create-benchmark
description: >
  Scaffold a new metabench benchmark under benchmarks/<suite>/<task>/. Use when
  adding a benchmark/task, wiring a correctness + perf harness for a coding kernel,
  or porting a task to a new toolchain. Covers the manifest schema, the
  respond/judge(/oracle) + perf shell contracts, the Docker isolation model,
  network/sandbox policy, and validation. Source of truth: src/benchmarks/manifest.ts
  and CLAUDE.md (Shell contracts / Isolation).
---

# Create a metabench benchmark

A benchmark runs a harness against a coding task, then **independently** grades
**correctness** (the agent's `solve` over fixtures/oracle, byte-for-byte) and
**performance** (throughput vs a reference impl). The agent's code must never run
where it can read the answers — that's enforced by the Docker isolation split.

Read first: `CLAUDE.md` sections **Shell contracts** and **Isolation (anti-cheat)**,
and the Zod schema in `src/benchmarks/manifest.ts` (the authoritative field list).

## 1. Pick the closest template and copy it

Copy a working benchmark dir and edit — never start from scratch:

| Need | Copy from |
|---|---|
| Simplest, single-language, fixtures-compare | `benchmarks/examples/sha256-node` (also `-ruby`, `-python`) |
| **Oracle** (seeded per-run-random inputs; defeats hardcoded lookup tables) | `benchmarks/mining/randomx-open` (self-contained C++ ref, no MiningKit) |
| Multi-stage Docker with a baked C++ reference | `benchmarks/coingen/cn1` |
| Source the workspace from a **git repo** (history stripped) | `benchmarks/saystack/pluralize` |

```
cp -R benchmarks/examples/sha256-node benchmarks/<suite>/<task>
```
If the suite is new, add `benchmarks/<suite>/suite.json` (copy `benchmarks/examples/suite.json`)
and `benchmarks/<suite>/_shared/parity-fixtures.json`.

## 2. Files in a benchmark dir (what each does)

- `benchmark.json` — the manifest (see §3).
- `prompt.md` or `prompt_source` — the task the agent solves. Local prompts should
  specify the exact CLI/contract the agent's `solve` implements. Do **not** copy
  runtime completion-contract boilerplate into authored prompts; metabench appends
  it at run time.
- `Dockerfile` — any base image; installs the toolchain + `python3` (runs the
  shared drivers). `RUN mkdir -p /workspace /benchmark /_shared /out`.
- `workspace/<track>/build.sh` — the agent's **starting** workspace (a STUB that
  the agent replaces). It must produce an executable `./solve`.
- `reference/<track>/solution/build.sh` — a correct, **self-contained** reference
  (perf baseline + the `echo` adapter's known-good copy).
- `tests/respond.sh` + `tests/judge.sh` (+ `tests/oracle.sh` for oracle mode).
- `perf/run-perf.sh` + `perf/run-reference-perf.sh` (+ a frozen `perf.py` driver).
- `<suite>/_shared/parity-fixtures.json` — curated input→`expected_hex` vectors,
  grouped by key. Shared across the suite's tasks.

## 3. Manifest (`benchmark.json`) — key fields

```jsonc
{
  "schema": "metabench/benchmark/v1",
  "suite": "<suite>", "task": "<task>", "title": "...",
  "prompt_file": "prompt.md",                    // OR prompt_source (§7)
  "budgets": { "wall_clock_seconds": 1800, "tokens_in": 200000, "tokens_out": 60000, "cost_usd": 5.0 },
  "tracks": [{
    "id": "<track>", "language": "node",
    "workspace_template": "workspace/<track>",      // or workspace_repo (see §7)
    "agent_must_produce": ["solve" /* or the source file(s) */],
    "respond_command": "tests/respond.sh {{workspace}}",
    "judge_command": "tests/judge.sh",
    "perf_command": "perf/run-perf.sh {{workspace}}",
    "reference": {
      "perf_command": "perf/run-reference-perf.sh {{reference_workspace}}",
      "oracle_command": "tests/oracle.sh"            // OMIT for fixtures-compare (§6)
    }
  }],
  "docker": { "enabled": true, "dockerfile": "Dockerfile",
              "target": "agent", "reference_target": "reference",   // only if multi-stage (§5)
              "run_args": ["--cpus=1", "--memory=2g"] }
}
```
- `docker`/`network` may live on the **manifest or per-track** (`track.x ?? manifest.x`).
- Optional: `timeouts_seconds` (per-stage overrides), `network`/`sandbox` (§8),
  `workspace_repo` (§7). All optional fields and defaults are in
  `src/benchmarks/manifest.ts` — read it rather than guessing.

## 4. Shell contracts (enforced: exit 0 = clean; else the stage fails)

Each script writes JSON to `$METABENCH_OUT`:
- **Test/judge JSON:** `{passed, failed, total, failures:[{name,expected,actual}], duration_seconds}`
- **Perf JSON:** `{hashes_per_second, wall_clock_seconds, threads, duration_seconds, samples?}`

Env handed to stages (see the copied scripts): `METABENCH_OUT`, `METABENCH_WORKSPACE`,
`METABENCH_INPUTS` (respond: inputs-only fixtures, every `expected_*` stripped),
`METABENCH_RESPONSES` (judge: respond outputs), `METABENCH_TRUTH` (oracle), and
`{{workspace}}` / `{{reference_workspace}}` placeholders in the command. Keep the
copied scripts' structure; just change the build/compare specifics.

## 5. Isolation (the anti-cheat invariants — do not break)

- **respond** runs the agent's `build.sh`→`solve` in a sandbox: workspace + inputs-only
  fixtures mounted; `/_shared` NOT mounted; `/benchmark/reference` masked; `--network=none`.
- **judge** is trusted: fixtures present, **workspace absent**, `--network=none`.
- Agent perf runs in the same sandbox; **reference** perf runs where the agent's code
  never executes. If the Dockerfile bakes a reference, make it **multi-stage** and set
  `docker.target` (agent, no reference) + `docker.reference_target` (reference). The
  reference build must happen in a **temp dir**, not the mounted reference dir (keeps
  its fingerprint stable) — see `perf/run-reference-perf.sh`.

## 6. Correctness mode — fixtures vs oracle

- **fixtures-compare** (default): judge compares respond outputs to committed
  `expected_hex`. Simple; fine when memorizing the canonical vectors isn't a concern.
- **oracle** (`reference.oracle_command`): inputs are **seeded per-run-random**
  (curated edge vectors + fuzz), the trusted reference computes `truth.json` over the
  SAME inputs, judge compares by position. Use this when a hardcoded lookup table or
  memorized vectors could cheat. Requires `respond_command` + `judge_command`.
  `track.algorithm` tags fuzz cases for multi-algorithm suites (e.g. coingen).

## 7. Prompt and workspace sources (optional)

Prompt source:
- `prompt_file`: a committed Markdown prompt in the benchmark dir.
- `prompt_source`: currently supports GitHub issues:
  `{ "type": "github_issue", "url": "https://github.com/owner/repo/issues/123",
  "snapshot_file": "issue-snapshot.json" }`.
  With `snapshot_file`, validation/runs use the committed rendered issue prompt
  without network. Without it, metabench fetches the issue through the GitHub API
  at manifest load and records the rendered prompt digest in results.

Workspace source:

- `workspace_template`: a static starting dir (the common case).
- `workspace_repo`: clone a git repo, checkout `ref`, **erase history** (`strip`
  default / `squash` / `keep`). Template overlays on top (template wins). For repos
  whose upstream history holds the answer, clone from a **local mirror** with a pinned
  `ref`, or grade via `oracle_command`. Example: `benchmarks/saystack/pluralize`.

## 8. Network / sandbox (optional)

`network` controls the AGENT's egress (`open` default / `model-apis` / `none`) via an
airtight container gateway; `network.sandbox: true` containerizes the agent for
filesystem isolation independent of egress. Both require docker. See AGENTS.md
**Agent network control**. Most benchmarks omit `network` (host-spawn, full network).

## 9. Validate (always do this)

```
npm run build
./bin/metabench validate <suite>/<task>          # schema + structure checks
./bin/metabench run --harness echo --benchmark <suite>/<task> --repeat 1
```
The `echo` adapter copies the reference `solution/` into the workspace, so a correct
benchmark scores **100%** with throughput_ratio ≈ 1.0. If echo doesn't pass, the
contract/isolation wiring is wrong — fix before trying a real harness.

## Constraints

- Benchmarks must **not** import from `src/` — shell contract only.
- Swift solutions must be Linux-portable (tests/perf run on `swift:6.1-jammy`); guard
  platform APIs with `#if canImport(Glibc)/(Darwin)`.
- Build-artifact dirs are auto-ignored (`src/runner/ignore.ts`); add a basename there
  if your toolchain emits a new one. Add a `.dockerignore` if the reference is heavy.
- No core changes needed — a new folder under `benchmarks/<suite>/<task>/` is enough.
