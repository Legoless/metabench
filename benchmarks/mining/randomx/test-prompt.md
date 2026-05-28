# Harness specification: mining/randomx

This document is the spec for the engineer (or agent) writing the **test harness** for the `mining/randomx` benchmark. It is the analogue of `prompt.md` but for the harness side: `prompt.md` tells the solver what algorithm to implement; this file tells you what programs must exist to validate that solver's output.

The harness is **frozen relative to the solver**. It ships in `workspace/swift/` (and identically in `reference/swift/`) as `Sources/MetabenchHarness/main.swift` and `Sources/MetabenchPerf/main.swift`. The solver only modifies `Sources/Solution/RandomX.swift`; everything else must compile against the solver's output without changes.

## Two binaries

| Target | Purpose | Shell wrapper | Output env var |
|--------|---------|---------------|----------------|
| `MetabenchHarness` | Correctness — runs the solver's `RandomX.hash` against every fixture, compares to expected, writes pass/fail JSON. | `tests/run-tests.sh {{workspace}}` | `$METABENCH_OUT` |
| `MetabenchPerf` | Performance — runs `RandomX.hash` in a tight loop, reports throughput. | `perf/run-perf.sh {{workspace}}` | `$METABENCH_OUT` |

Each shell wrapper must:
1. `cd` into the workspace passed as `$1`.
2. `swift build -c release` the package, sending build logs to stderr.
3. `exec .build/release/MetabenchHarness` (or `MetabenchPerf`).

The Swift binary writes the JSON described below to the path in `$METABENCH_OUT` and exits 0 on a clean run. Non-zero exit means **infra error** (compile failure, missing fixtures, OOM); a test failure is signalled *inside* the JSON, not by exit code.

## Solver API (recap from prompt.md)

```swift
public enum RandomX {
    public final class Cache { public init(key: [UInt8]) }
    public static func hash(input: [UInt8], cache: Cache) -> [UInt8]
}
```

The harness imports the solver's `Solution` module and calls these symbols directly. No IPC, no subprocess — solver, harness, and reference are linked into the same Swift binary.

## Fixture format

`parity-fixtures.json` lives at the path declared by `suite.json::shared.parity_fixtures` (default `_shared/parity-fixtures.json`). One file per suite; the harness filters to the relevant algorithm by name.

```json
{
  "schema": "metabench/parity-fixtures/v1",
  "algorithm": "randomx",
  "groups": [
    {
      "name": "test key 000 (light mode)",
      "key_hex": "74657374206b65792030 3030",
      "vectors": [
        {
          "name": "Hash test 1a",
          "input_hex": "5468697320697320612074657374",
          "expected_hex": "639183aae1bf4c9a35884cb46b09cad9175f04efd7684e7262a0ac1c2f0b4e3f"
        }
      ]
    }
  ]
}
```

Rules:
- **Group by key.** RandomX `Cache` construction is expensive (Argon2d → 256 MiB cache + 8 SuperscalarHash programs, multi-second). The harness must build one `Cache` per group and reuse it across every vector in the group. Constructing a fresh `Cache` per vector would push test runs to hours.
- All bytes (key, input, expected) are hex-encoded. The harness hex-decodes to `[UInt8]` before calling the solver; no UTF-8 interpretation in the harness path.
- `expected_hex` is always exactly 64 hex chars (32 bytes). Validate at fixture-load time and reject malformed fixtures with a non-zero exit (infra error).
- Drop or ignore groups whose `algorithm` field does not match `"randomx"`.

## MetabenchHarness behavior

```
fixtures = loadFixtures(env["METABENCH_FIXTURES"] ?? defaultFixturesPath)
start    = monotonic()
results  = []
for group in fixtures.groups where fixtures.algorithm == "randomx":
    cache = RandomX.Cache(key: hexDecode(group.key_hex))
    for v in group.vectors:
        actual = RandomX.hash(input: hexDecode(v.input_hex), cache: cache)
        expected = hexDecode(v.expected_hex)
        results.append((name: "\(group.name) / \(v.name)",
                        expected: v.expected_hex,
                        actual: hexEncode(actual),
                        passed: actual == expected))
elapsed = monotonic() - start

write($METABENCH_OUT, json({
    passed:           count where r.passed,
    failed:           count where not r.passed,
    total:            count(results),
    failures:         [{name, expected, actual} for r in results where not r.passed],
    duration_seconds: elapsed
}))
exit 0
```

Output JSON schema (matches `src/results/schema.ts` in the runner — do not add or rename fields):

```json
{
  "passed": 51,
  "failed": 0,
  "total": 51,
  "failures": [],
  "duration_seconds": 187.4
}
```

Failure entry shape (only included when `passed == false`):

```json
{
  "name": "test key 000 (light mode) / Hash test 1a",
  "expected": "639183aae1bf4c9a35884cb46b09cad9175f04efd7684e7262a0ac1c2f0b4e3f",
  "actual":   "0000000000000000000000000000000000000000000000000000000000000000"
}
```

## MetabenchPerf behavior

```
cache = RandomX.Cache(key: utf8("test key 000"))   // canonical key
input = utf8("This is a test")                      // canonical input
warmupIters = 4
sampleIters = 16

# Warm up — not recorded (first hash is slower due to page faults, JIT warm-up).
for _ in 0..<warmupIters: _ = RandomX.hash(input: input, cache: cache)

samples = []
totalStart = monotonic()
for _ in 0..<sampleIters:
    t0 = monotonic()
    _ = RandomX.hash(input: input, cache: cache)
    samples.append(monotonic() - t0)
totalElapsed = monotonic() - totalStart

hps = Double(sampleIters) / sum(samples)            // hash-only rate

write($METABENCH_OUT, json({
    hashes_per_second: hps,
    wall_clock_seconds: totalElapsed,
    threads: 1,
    duration_seconds: totalElapsed,
    samples: samples
}))
exit 0
```

Output JSON schema:

```json
{
  "hashes_per_second": 142.7,
  "wall_clock_seconds": 0.112,
  "threads": 1,
  "duration_seconds": 0.112,
  "samples": [0.007, 0.007, 0.007, ...]
}
```

Rules:
- **Do not time `Cache` construction.** It is amortized in real mining and dwarfs single-hash cost. Build the `Cache` once before the warmup loop.
- **Single-threaded.** `threads: 1` always. Multi-threading is the runner's concern.
- `hashes_per_second = sampleIters / sum(samples)`, *not* `sampleIters / totalElapsed`. We want the hash-only rate excluding loop overhead.
- 4 warmup + 16 sample iterations is the default. If a benchmark ever needs different values, expose via `METABENCH_PERF_WARMUP` / `METABENCH_PERF_SAMPLES` env vars; do not hardcode different defaults per task.

## Shell wrappers

`tests/run-tests.sh`:

```sh
#!/usr/bin/env bash
set -euo pipefail
cd "$1"
swift build -c release --product MetabenchHarness >&2
exec .build/release/MetabenchHarness
```

`perf/run-perf.sh`:

```sh
#!/usr/bin/env bash
set -euo pipefail
cd "$1"
swift build -c release --product MetabenchPerf >&2
exec .build/release/MetabenchPerf
```

Both must be committed with `chmod +x`. Build logs go to stderr so they do not collide with the `$METABENCH_OUT` JSON file the binary writes.

## Constraints on the harness

- The harness **must not** import the reference implementation. It calls `RandomX.hash` (the solver's symbol) via the `Solution` module only. The reference lives in `reference/swift/` and is the comparison target for perf, never linked into the solver workspace.
- The harness **must not** invent or modify fixtures at runtime. It only verifies against the on-disk JSON.
- No network, no logging to stdout/stderr on the success path (build logs to stderr are fine).
- The harness must compile and run against a stub `RandomX.swift` that returns `Array(repeating: 0, count: 32)`. Every fixture will fail, but the JSON output must still be well-formed (`passed: 0, failed: 51, total: 51`). This is the smoke test for "did the harness itself build correctly?"
- Memory budget: one `Cache` (~256 MiB) per group. Two groups = ~512 MiB peak. Account for this when adding groups; keep total ≤ 1 GiB.

## Bring-up checklist

1. Write `Sources/MetabenchHarness/main.swift` against a single-vector stub fixture. Confirm it compiles, runs, writes the JSON, exits 0.
2. Lift real fixtures from `tevador/RandomX/src/tests/tests.cpp` into `parity-fixtures.json`. The three vectors quoted in `prompt.md` are confirmed; add the rest from the same file. Target ≥ 30 vectors across ≥ 2 keys.
3. Write `Sources/MetabenchPerf/main.swift` per the rules above.
4. Wire `tests/run-tests.sh` + `perf/run-perf.sh` and `chmod +x` both. Confirm `./bin/metabench.js validate mining/randomx` passes.
5. Smoke-test with the `echo` adapter (copies the reference solution into the workspace): `./bin/metabench.js run --harness echo --benchmark mining/randomx`. Expect `passed == total` and a non-zero `hashes_per_second`.
