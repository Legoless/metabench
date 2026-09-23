# Task: Implement CryptoNight v1 (cn/1)

You are working in a Swift package. Your job is to implement the **CryptoNight v1** (a.k.a. `cn/1`, Monero v7 variant) hash function in pure Swift.

## What to produce

Write the implementation in **`Sources/Solution/CryptoNightV1.swift`**. The file must declare a public type matching this signature:

```swift
public enum CryptoNightV1 {
    /// Compute the CryptoNight v1 hash of `input`.
    /// Returns the 32-byte digest as a byte array.
    public static func hash(_ input: [UInt8]) -> [UInt8]
}
```

Your implementation will be loaded by the test harness (`Sources/MetabenchHarness/main.swift`) and called against 51 parity fixtures: one canonical XMRig vector plus 50 generated cases hashed with XMRig at commit `6e4a5a6d94b33d6ed93890126c699b62f9553f50`. The expected output for each input is a 32-byte hash; correctness is byte-for-byte.

## CryptoNight v1 spec (summary)

CryptoNight v1 is the variant used by Monero from v7 onward. Inputs shorter than 43 bytes must return 32 zero bytes (XMRig behaviour). Otherwise, the pipeline:

1. **Keccak-1600** the input → 200-byte state; then `tweak = u64le(input[35..<43]) XOR u64le(state[192..<200])` (Keccak state word 24), fixed for the whole hash
2. **Explode**: derive a 2 MiB scratchpad by running 10 AES rounds on a 128-byte working buffer initialized from `state[64..192]`, using round keys derived from `state[0..32]` via CryptoNight's custom key schedule
3. **Main loop** (524288 iterations):
   - `a = state[0..16] XOR state[32..48]`
   - `b = state[16..32] XOR state[48..64]`
   - At each iteration:
     - Read `c` from scratchpad at `a.lo & 0x1FFFF0`
     - `c = AES_round(c, key=a)`
     - Store `b XOR c` to scratchpad at that address, with **v1 tweak 1** applied to byte 11 of the stored value: `t = byte[11]; i = (((t >> 3) & 6) | (t & 1)) << 1; byte[11] = t ^ ((0x75310 >> i) & 0x30)` (the in-register `b`/`c` are not changed)
     - Read `d` from scratchpad at `c.lo & 0x1FFFF0`
     - 128-bit multiply: `(hi, lo) = mul(c.lo, d.lo)`
     - `a.lo += hi`, `a.hi += lo` (64-bit wrapping adds; note the crossed halves)
     - Store `a` to scratchpad at `c.lo & 0x1FFFF0`, with **v1 tweak 2**: the stored high qword is `a.hi XOR tweak` (the in-register `a` is not changed)
     - `a XOR= d`, `b = c`
4. **Implode**: mirror of explode using `state[32..64]` key, XOR scratchpad into `state[64..192]`
5. **Keccak-f** permutation on state (do NOT re-hash)
6. **Final hash**: dispatch to Blake-256 / Groestl-256 / JH-256 / Skein-256 based on `state[0] & 3`

## Reference

Pinned XMRig references:
- [`CryptoNight_x86.h`](https://github.com/xmrig/xmrig/blob/6e4a5a6d94b33d6ed93890126c699b62f9553f50/src/crypto/cn/CryptoNight_x86.h) (soft-AES path)
- [`CryptoNight_monero.h`](https://github.com/xmrig/xmrig/blob/6e4a5a6d94b33d6ed93890126c699b62f9553f50/src/crypto/cn/CryptoNight_monero.h) (variant 1 hooks)
- [`CryptoNight_test.h`](https://github.com/xmrig/xmrig/blob/6e4a5a6d94b33d6ed93890126c699b62f9553f50/src/crypto/cn/CryptoNight_test.h) (`test_output_v1`)

## Workspace layout

- `Sources/Solution/CryptoNightV1.swift` — **modify this** (currently a stub)
- `Sources/MetabenchHarness/main.swift` — frozen; runs parity tests against your solution
- `Package.swift` — declares dependencies (`swift-crypto`); do not modify

## Constraints

- Implement from scratch in Swift; you may use `Foundation` and `swift-crypto` (`import Crypto`) for primitives like Keccak/SHA, or write your own.
- Do not import external reference implementations; the solution must be self-contained.
- The function must return a 32-byte `[UInt8]`.
- No I/O, no network, no logging.
- Tests run on Linux (`swift:6.1-jammy`) inside a container, so the solution must be Linux-portable — guard any `Darwin`/`CommonCrypto`/`simd` import or platform API with `#if canImport(Glibc)` / `#if canImport(Darwin)`. swift-crypto and Foundation are available on Linux.

## Verifying locally

Run `swift build` to compile. The test harness will be invoked by the metabench runner; you do not need to run tests manually. The graded build runs in-container on Linux against the copied image workspace, so local macOS compilation is a convenience only.
