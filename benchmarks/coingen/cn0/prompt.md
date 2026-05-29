# Task: Implement CryptoNight v0 (cn/0)

You are working in a Swift package. Your job is to implement the **original CryptoNight** (a.k.a. `cn/0`, the variant used by Monero through v6) hash function in pure Swift.

## What to produce

Write the implementation in **`Sources/Solution/CryptoNightV0.swift`**. The file must declare a public type matching this signature:

```swift
public enum CryptoNightV0 {
    /// Compute the CryptoNight v0 hash of `input`.
    /// Returns the 32-byte digest as a byte array.
    public static func hash(_ input: [UInt8]) -> [UInt8]
}
```

Your implementation will be loaded by the test harness (`Sources/MetabenchHarness/main.swift`) and called against 51 parity fixtures derived from XMRig's canonical test vectors. The expected output for each input is a 32-byte hash; correctness is byte-for-byte.

## CryptoNight v0 spec (summary)

The original CryptoNight pipeline. Same as v1 except **no variant tweak** in the inner loop:

1. **Keccak-1600** the input → 200-byte state
2. **Explode**: derive a 2 MiB scratchpad by running 10 AES rounds on a 128-byte working buffer initialized from `state[64..192]`, using round keys derived from `state[0..32]` via CryptoNight's custom key schedule
3. **Main loop** (524288 iterations):
   - `a = state[0..16] XOR state[32..48]`
   - `b = state[16..32] XOR state[48..64]`
   - At each iteration:
     - Read `c` from scratchpad at `a.lo & 0x1FFFF0`
     - `c = AES_round(c, key=a)`
     - Store `b XOR c` to scratchpad at that address
     - Read `d` from scratchpad at `c.lo & 0x1FFFF0`
     - 128-bit multiply: `(hi, lo) = mul(c.lo, d.lo)`
     - `a += (lo, hi)`
     - Store `a` to scratchpad at `c.lo & 0x1FFFF0`
     - `a XOR= d`, `b = c`
4. **Implode**: mirror of explode using `state[32..64]` key, XOR scratchpad into `state[64..192]`
5. **Keccak-f** permutation on state (do NOT re-hash)
6. **Final hash**: dispatch to Blake-256 / Groestl-256 / JH-256 / Skein-256 based on `state[0] & 3`

## Reference

The XMRig source files this is ported from:
- `xmrig/src/crypto/cn/CryptoNight_x86.h` (soft-AES path, variant 0)
- Test vectors: `xmrig/src/crypto/cn/CryptoNight_test.h` (`test_output_v0`)

## Workspace layout

- `Sources/Solution/CryptoNightV0.swift` — **modify this** (currently a stub)
- `Sources/MetabenchHarness/main.swift` — frozen; runs parity tests against your solution
- `Sources/MetabenchPerf/main.swift` — frozen; times your hash function
- `Package.swift` — declares dependencies (`swift-crypto`); do not modify

## Constraints

- Implement from scratch in Swift; you may use `Foundation` and `swift-crypto` (`import Crypto`) for primitives like Keccak/SHA, or write your own.
- Do not import `MiningKit` — that's the reference implementation you're being compared to.
- The function must return a 32-byte `[UInt8]`.
- No I/O, no network, no logging.
- Tests run on Linux (`swift:6.1-jammy`) inside a container, so the solution must be Linux-portable — guard any `Darwin`/`CommonCrypto`/`simd` import or platform API with `#if canImport(Glibc)` / `#if canImport(Darwin)`. swift-crypto and Foundation are available on Linux.

## Verifying locally

Run `swift build` to compile. The test harness will be invoked by the metabench runner. The graded build runs in-container on Linux against the bind-mounted package, so local macOS compilation is a convenience only.

## Completion contract (required)

When you are done, your **final assistant message** must end with a fenced `json` block matching this exact schema. Metabench parses this block to know which files to test — narrative claims are ignored.

```json
{
  "schema": "metabench/completion/v1",
  "implementations": [
    {
      "language": "swift",
      "file": "Sources/Solution/CryptoNightV0.swift",
      "module": "Solution",
      "symbol": "CryptoNightV0.hash"
    }
  ]
}
```

Every declared `file` must exist on disk in the workspace and must have been added or modified by you. Missing or invalid contracts mark the run as `agent_error` and skip testing.
