# Task: Implement RandomX

You are working in a Swift package. Your job is to implement the **RandomX** proof-of-work hash function (the algorithm used by Monero since network upgrade v12, November 2019) in pure Swift.

RandomX is substantially more complex than CryptoNight: it runs a randomly generated program inside a small VM, with a 2 MiB scratchpad and a 256 MiB Argon2d-derived cache. Read the canonical specification before you start:

- Spec: https://github.com/tevador/RandomX/blob/102f8acf90a7649ada410de5499a7ec62e49e1da/doc/specs.md
- Reference C++ impl: https://github.com/tevador/RandomX/tree/102f8acf90a7649ada410de5499a7ec62e49e1da/src
- Test vectors: https://github.com/tevador/RandomX/blob/102f8acf90a7649ada410de5499a7ec62e49e1da/src/tests/tests.cpp

This document summarizes the contract and the parts where mistakes are most common. Whenever this document is ambiguous or silent, the spec is authoritative.

## What to produce

Write the **entire** implementation in a single file, **`Sources/Solution/RandomX.swift`**, in pure Swift. This is the **only** file that is graded — the grader copies just `Sources/Solution/RandomX.swift` onto clean scaffolding, so any other file you create (extra Swift sources, C modules, `Package.swift` edits) is **discarded** and will break the graded build. Do **not** add new targets/modules or modify `Package.swift`.

The file must declare a public namespace matching this signature:

```swift
public enum RandomX {
    /// Pre-computed cache derived from a `key`. Reused across many hashes.
    /// Holds the 256 MiB Argon2d-derived cache plus any pre-computed
    /// auxiliary tables (e.g. the SuperscalarHash programs) needed for
    /// light-mode dataset reads.
    public final class Cache {
        public init(key: [UInt8])
    }

    /// Compute the RandomX hash of `input` using the given `cache`.
    /// Returns the 32-byte digest. Light mode: the 2 GiB dataset is NOT
    /// materialized; dataset entries are computed on demand from `cache`.
    public static func hash(input: [UInt8], cache: Cache) -> [UInt8]
}
```

Constraints on the API:

- `Cache.init(key:)` may take seconds; the harness amortizes it over many calls to `hash`.
- `hash(input:cache:)` must be **deterministic** (same `(key, input)` always returns the same 32 bytes) and **thread-safe across distinct `Cache` instances**. It does not need to be reentrant on the *same* `Cache` instance unless trivially so — the harness will only call it sequentially per cache.
- The returned array must be exactly 32 bytes.

Your implementation will be loaded by the test harness (`Sources/MetabenchHarness/main.swift`) and called against parity fixtures derived from RandomX's canonical test vectors. Correctness is byte-for-byte; floating-point divergence anywhere in the VM **will** produce wrong digests.

## High-level pipeline

For input `M` and cache `C` derived from key `K`:

1. `tempHash ← Blake2b-512(M)` — 64 bytes.
2. Fill the 2 MiB **Scratchpad** with `AesGenerator1R(tempHash)` (spec §3.4).
3. Reset FP rounding mode to *round-to-nearest-even* (`FE_TONEAREST`).
4. Initialize the **RegisterFile** (256 bytes: 8×`r`, 4×`a`, 4×`f`, 4×`e`; `a/f/e` are pairs of `f64`).
5. For `chain` in `0 ..< RANDOMX_PROGRAM_COUNT` (8 iterations):
   1. Generate a Program (16 entropy words + 256 instructions, total 2176 bytes) via `AesGenerator4R(tempHash)` (spec §3.5).
   2. Apply per-program initialization from the entropy (a-register seeding, `ma`/`mx` memory pointers, address-register selection, `datasetOffset`, `eMask`) (spec §4.5).
   3. Execute the Program `RANDOMX_PROGRAM_ITERATIONS` (= 2048) times against the scratchpad + cache (spec §4.6).
   4. If this is **not** the last chain: `tempHash ← Blake2b-512(RegisterFile)` (64 bytes).
6. Finalization:
   1. `AesHash1R(Scratchpad) → 64 bytes`, written **over the four `a` registers** in the RegisterFile (spec §3.6).
   2. `output ← Blake2b-256(RegisterFile)` — 32 bytes. **This is the result.**

The C reference for this loop is `randomx_calculate_hash` in `src/randomx.cpp`. If your implementation matches that function's behavior line-for-line, you are correct.

## Configuration constants

These are the Monero/RandomX defaults (`src/configuration.h`). Hard-code them — they do not change for this task.

| Name | Value | Description |
|------|-------|-------------|
| `RANDOMX_ARGON_MEMORY` | `262144` | Argon2d memory cost, in KiB (= 256 MiB) |
| `RANDOMX_ARGON_ITERATIONS` | `3` | Argon2d pass count |
| `RANDOMX_ARGON_LANES` | `1` | Argon2d parallelism |
| `RANDOMX_ARGON_SALT` | `52 61 6E 64 6F 6D 58 03` (`"RandomX"` + `0x03`, 8 bytes) | Argon2d salt |
| `RANDOMX_CACHE_ACCESSES` | `8` | SuperscalarHash chains per dataset item |
| `RANDOMX_SUPERSCALAR_LATENCY` | `170` | SuperscalarHash generator latency target |
| `RANDOMX_DATASET_BASE_SIZE` | `2147483648` | 2 GiB |
| `RANDOMX_DATASET_EXTRA_SIZE` | `33554368` | Extra dataset bytes |
| `RANDOMX_PROGRAM_SIZE` | `256` | Instructions per Program |
| `RANDOMX_PROGRAM_ITERATIONS` | `2048` | VM iterations per Program |
| `RANDOMX_PROGRAM_COUNT` | `8` | Programs per hash |
| `RANDOMX_JUMP_BITS` | `8` | `CBRANCH` condition mask width |
| `RANDOMX_JUMP_OFFSET` | `8` | `CBRANCH` condition mask offset |
| `RANDOMX_SCRATCHPAD_L1` | `16384` | Scratchpad L1 size (bytes) |
| `RANDOMX_SCRATCHPAD_L2` | `262144` | Scratchpad L2 size (bytes) |
| `RANDOMX_SCRATCHPAD_L3` | `2097152` | Scratchpad L3 size (bytes) |

Derived constants you will need:
- `CacheLineSize = 64` bytes
- `ScratchpadL3Mask64 = (RANDOMX_SCRATCHPAD_L3 - 1) & ~63` (aligns to 64-byte boundary, used for `spAddr0`/`spAddr1`)
- `ScratchpadL3Mask = (RANDOMX_SCRATCHPAD_L3 - 1) & ~7`  (aligns to 8-byte boundary, used by `ISTORE`/L3 loads)
- `CacheLineAlignMask = (RANDOMX_DATASET_BASE_SIZE - 1) & ~63`
- `DatasetExtraItems = RANDOMX_DATASET_EXTRA_SIZE / CacheLineSize`
- `RegistersCount = 8`, `RegisterCountFlt = 4`

## Sub-primitives

You must implement all of these primitives from scratch. `swift-crypto`'s `Crypto` module exposes SHA-2 / AES-GCM and similar, but **not** Blake2b, the raw AES round (`AESENC`/`AESENCLAST`), or Argon2d — so you cannot rely on it for any of them.

### Blake2b
- 512-bit and 256-bit output variants, both unkeyed, no personalization.
- Used in three places: input-hash (512), inter-program seed update (512), final hash (256).

### Argon2d (raw-memory mode)
- Version `0x13` (1.3), type **Argon2d** (data-dependent — not 2i or 2id).
- Parameters: `m = 262144` KiB, `t = 3`, `p = 1`, salt = 8-byte constant above, password = the key, no associated data, no secret key.
- **Output is NOT the standard Argon2d tag.** RandomX reads the entire final memory matrix directly as the cache. Concretely: after the 3rd pass, the 1024-bit memory blocks (in their final state) are the cache, in their natural order. The cache is 262144 blocks × 1024 bits = 256 MiB.
- The Argon2 H' / G compression function operates on Blake2b-512 internally; no fancy tweaks.

### AES round (single round, not full AES)
RandomX uses the AES round function (`AESENC` / `AESENCLAST`) as a mixer, *not* full AES. You need:
- `AesGenerator1R` (spec §3.4): seed = 64 bytes → keystream filling 2 MiB. Four parallel lanes, one AES round per 64-byte block, key schedule is fixed constants `genKey[0..3]`.
- `AesGenerator4R` (spec §3.5): seed = 64 bytes → 2176-byte Program. Four parallel lanes, **four** AES rounds per output block, eight fixed key constants.
- `AesHash1R` (spec §3.6): hashes the 2 MiB scratchpad down to 64 bytes. Four lanes, single AES round per 64-byte input block, final two AES rounds with fixed finalizer keys.
- `genKey` / `hashKey` constants are listed in spec §3.4–§3.6. Do not invent them; copy verbatim.

### Floating point
- IEEE 754 binary64. Subnormals are not generated by RandomX (operands are kept in safe ranges by `eMask` / `getSmallPositiveFloatBits`), but your platform must not flush subnormals to zero either — set FTZ/DAZ off if you control it.
- FP rounding mode must follow `CFROUND`. Call `fesetround`/`fegetround` directly from Swift — they are exposed by the platform C-library module, so **no C shim is needed**. Import it as `#if canImport(Glibc)` `import Glibc` `#elseif canImport(Darwin)` `import Darwin` `#endif`, then call e.g. `fesetround(FE_TONEAREST)`. The graded build is Linux/Glibc.

## Cache initialization

```
cache_bytes ← Argon2d-raw(
    password   = key,
    salt       = RANDOMX_ARGON_SALT,
    memory_KiB = RANDOMX_ARGON_MEMORY,
    iterations = RANDOMX_ARGON_ITERATIONS,
    lanes      = RANDOMX_ARGON_LANES,
    version    = 0x13,
    type       = Argon2d,
    secret     = "",
    assoc_data = "")
// cache_bytes is the raw 256 MiB memory matrix, NOT the Argon2 tag.
```

In addition to the raw cache, you must build the 8 **SuperscalarHash programs** required by light-mode dataset reads (spec §6). They are generated by a deterministic PRNG seeded from the cache itself — see `randomx_init_cache` in `src/dataset.cpp` and `Blake2Generator` / `randomx::generateSuperscalar` in `src/superscalar.cpp`.

## Scratchpad layout

The 2 MiB scratchpad is treated as:
- L1: first 16 KiB (used by ops with smallest address mask)
- L2: first 256 KiB (medium mask)
- L3: full 2 MiB (largest mask)

Each VM iteration loads `r0..r7` (XOR), `f0..f3` (replace, converted from int32×2 to f64×2), and `e0..e3` (replace, masked through `eMask` to keep them in a positive bounded range) from scratchpad addresses `spAddr0`/`spAddr1`, executes the 256 instructions, computes a dataset read of 64 bytes XOR'd into `r`, then stores the registers back. See spec §4.6 for the exact pre/post-iteration sequence and `spAddr` update rules.

## Instruction set (29 opcodes)

Each instruction is 8 bytes: `opcode (1) | dst (1) | src (1) | mod (1) | imm32 (4)`. The opcode is mapped to one of 29 operations via the **frequency table** in spec §5.1 — opcodes 0..255 are partitioned into ranges of unequal width so frequent ops (e.g. `IADD_RS`, `IMUL_R`) get many opcode values. Implement the table verbatim from §5.1.

Integer ops on `r0..r7` (unsigned 64-bit):
- `IADD_RS` — `dst += (src << shift) [+ imm32 if dst==RegisterNeedsDisplacement]`
- `IADD_M` — `dst += load64(scratchpad, addr)`
- `ISUB_R`, `ISUB_M`
- `IMUL_R`, `IMUL_M`
- `IMULH_R`, `IMULH_M` — high 64 bits of **unsigned** 128-bit product
- `ISMULH_R`, `ISMULH_M` — high 64 bits of **signed** 128-bit product
- `IMUL_RCP` — `dst *= reciprocal(imm32)` where `reciprocal(x) = floor(2^64 * 2^k / x) mod 2^64` for the appropriate `k`. Pre-computed at instruction-decode time. Skipped (no-op) when `imm32` is 0 or a power of 2.
- `INEG_R` — `dst = -dst` (two's complement)
- `IXOR_R`, `IXOR_M`
- `IROR_R`, `IROL_R` — rotate by `src & 63` bits
- `ISWAP_R` — swap `dst` and `src` (no-op if `dst == src`)

Float ops on `f0..f3` (additive group) and `e0..e3` (multiplicative group); each register is a pair of f64:
- `FSWAP_R` — swap the two f64 lanes
- `FADD_R` — `f[dst] += a[src]` (operates on both lanes; `src` indexes the `a` group)
- `FADD_M` — `f[dst] += load_cvt_i32x2(scratchpad, addr)` (each 32-bit halfword is sign-extended to int64 then converted to f64)
- `FSUB_R`, `FSUB_M`
- `FSCAL_R` — `f[dst] ^= 0x80F0000000000000` on each lane's bit pattern (flips sign, XORs upper 7 exponent bits)
- `FMUL_R` — `e[dst] *= a[src]`
- `FDIV_M` — `e[dst] /= mask_e(load_cvt_i32x2(scratchpad, addr))` (loaded value masked through `eMask`)
- `FSQRT_R` — `e[dst] = sqrt(e[dst])` (operand is already positive by construction)

Control:
- `CFROUND` — sets FP rounding mode to `(src ROR imm32) & 3`, mapped: 0→nearest, 1→down, 2→up, 3→toward-zero
- `CBRANCH` — `dst += imm32 (sign-extended, with bit `RANDOMX_JUMP_OFFSET` forced); if `(dst & condition_mask) == 0`, branch to the target PC stored at decode time (or, in the interpreter, search backward for the matching target).` The condition mask is `((1 << RANDOMX_JUMP_BITS) - 1) << (RANDOMX_JUMP_OFFSET + shift)` where `shift = mod >> 4`.
- `ISTORE` — `store64(scratchpad, addr, src)` (address is taken from `dst`, masked by L1/L2/L3 depending on `mod` field's top bit)

Address computation (`addr` for `*_M` and `ISTORE`): see spec §5.1, §5.5. Summary: `addr = (reg[src] + sign_extend(imm32)) & mask`, where `mask` is `RANDOMX_SCRATCHPAD_L1_Mask`, `L2_Mask`, or `L3_Mask` depending on `(mod & 3)` for reads, or the `mod` high bit for `ISTORE`.

## Floating-point gotchas

These are where almost every clean-room RandomX implementation breaks. Test small first.

1. **`a` register seeding** (spec §4.5.2, `getSmallPositiveFloatBits`):
   ```
   exponent = (entropy >> 59)                        // top 5 bits
   exponent &= ((1 << ConstExponentBits) - 1)        // mask to ConstExponentBits = 4
   exponent |= staticExponentBits                    // = 0x300 (bias=1023, top bit cleared)
   exponent <<= mantissaBits (52)
   mantissa = entropy & mantissaMask
   bits = exponent | mantissa
   value = bitcast<f64>(bits)
   ```
   Result lives in `[1, 2)` with controlled exponent.
2. **`e` mask construction** (`getFloatMask`, applied at register load and `FDIV_M`):
   ```
   mask22bit = (1 << 22) - 1
   exponent  = entropy >> 60                          // top 4 bits
   exponent <<= 52
   exponent |= constExponentMask  (= 0x3*0xFF... pattern; see source)
   mantissa  = entropy & mask22bit | dynamicMantissaMask
   bits      = exponent | mantissa
   ```
   See `src/intrin_portable.h` (`maskRegisterExponentMantissa`, `getFloatMask`) for the exact bit pattern.
3. **`load_cvt_i32x2`**: load 8 bytes from scratchpad, interpret as two **signed** int32, convert each to f64. Order: low-32 → lane 0, high-32 → lane 1.
4. **Rounding mode** persists across iterations of the same program but is reset to `FE_TONEAREST` at the start of each hash (step 3 of the pipeline).
5. **NaN/Inf**: should never be produced if inputs and masks are correct. If you see them, you have a bug — do not paper over with `isfinite` clamps.
6. **`FSQRT_R`**: the input is already non-negative because `e` registers go through `eMask`. Use `sqrt` (`Foundation.sqrt`); do not clamp to 0.

## Light-mode dataset reads

In full mode the dataset is 2080 MiB. In light mode (what you must implement), each 64-byte dataset entry is computed on demand:

```
itemNumber = (datasetOffset + ma) / 64               // ma is updated per iteration
mix[0..7]  = init from itemNumber (see spec §7.3)
for c in 0..<RANDOMX_CACHE_ACCESSES (= 8):
    cacheIndex = mix[registerValue] mod (cacheSize / 64)
    cacheLine  = cache[cacheIndex * 64 ..< cacheIndex * 64 + 64]   // 8 × u64
    mix       ^= cacheLine
    runSuperscalarHash(programs[c], mix)             // 8 programs, generated at cache init
result = mix                                          // 64 bytes
result XOR= r                                         // XORed into r-registers in caller
```

`registerValue` is updated each chain to the value of a designated register inside `mix`. The 8 SuperscalarHash programs are generated once at `Cache` construction time from the cache key via `Blake2Generator`. See spec §6 and `src/dataset.cpp::initDatasetItem`.

## Reference and test vectors

Authoritative test vectors live in `src/tests/tests.cpp` at RandomX commit `102f8acf90a7649ada410de5499a7ec62e49e1da`. The harness uses the **light-mode interpreter** vectors. These three are confirmed verbatim from that file and must pass:

| Key (UTF-8) | Input (UTF-8) | Expected hash (hex) |
|-------------|---------------|---------------------|
| `test key 000` | `This is a test` | `639183aae1bf4c9a35884cb46b09cad9175f04efd7684e7262a0ac1c2f0b4e3f` |
| `test key 000` | `Lorem ipsum dolor sit amet` | `300a0adb47603dedb42228ccb2b211104f4da45af709cd7547cd049e9489c969` |
| `test key 000` | `sed do eiusmod tempor incididunt ut labore et dolore magna aliqua` | `c36d4ed4191e617309867ed66a443be4075014e2b061bcdaf9ce7b721d2b77a8` |

The full fixture set (loaded by the harness from `judge/fixtures.json`) contains four canonical `tests.cpp` cases and six additional local inputs. All ten recorded hashes were verified with the official v1.2.1 light-mode library at the pinned commit above. Correctness is byte-for-byte; a single divergent fixture marks the run as failed.

Recommended bring-up order (build smallest correct piece first):
1. Blake2b — verify against any standard test vectors.
2. AES single round — verify with a known plaintext/key against `openssl enc -aes-128-ecb -K <key>` minus the final XOR.
3. `AesGenerator1R` — known seed produces a fixed first 64 bytes (extract from RandomX reference impl debug output).
4. Argon2d in raw-memory mode — compare cache[0..64] against reference for `key = "test key 000"`.
5. Program generation + a single program iteration with zeroed scratchpad — compare register file against reference.
6. Full hash on the first test vector.

## Workspace layout

- `Sources/Solution/RandomX.swift` — **the only file you edit** (currently a stub returning zeros) and **the only file graded**.
- `Sources/MetabenchHarness/main.swift` — frozen; loads `judge/fixtures.json` and calls `RandomX.hash`.
- `Package.swift` — declares dependencies (`swift-crypto` for Blake2b/AES). **Do not modify it, and do not add new targets or modules** — such changes are discarded before grading.
- `judge/fixtures.json` — frozen test vectors; do not edit.

## Constraints

- Implement from scratch in **pure Swift, entirely within `Sources/Solution/RandomX.swift`**. You may use `Foundation`, `swift-crypto` (`import Crypto`), and the platform C-library module (`Glibc`/`Darwin`) for `fesetround`. Do **not** add C shims, extra modules, or new `Package.swift` targets. No GPL-licensed dependencies.
- Do not import the reference implementation module — it is the comparison target and is excluded from the agent's workspace.
- **Light mode only.** Do not allocate a 2 GiB dataset; compute dataset entries on demand.
- The function `RandomX.hash` must return exactly 32 bytes.
- No I/O, no network, no logging on the hot path (Cache construction may log if absolutely necessary but prefer silent).
- Single-threaded execution is acceptable; the harness will not call into the same `Cache` from multiple threads.
- Memory: the harness gives you ~512 MiB headroom above the cache. Stay under it.
- **The harness builds and runs your solution on Linux** (`swift:6.1-jammy`, Swift 6.1, aarch64) inside a container — **not** macOS. Get FP-rounding control by calling `fesetround` from the platform C-library module, guarded with `#if canImport(Glibc)` `import Glibc` (Linux) `#elseif canImport(Darwin)` `import Darwin` (macOS) `#endif`; `<fenv.h>` symbols (`fesetround`, `FE_TONEAREST`, …) are available via glibc, so **no separate C target is required**. The build that counts is the Linux one.

## Verifying locally

Run `swift build -c release` to compile — that is what the grader runs (in-container on Linux; a local macOS build is a convenience only). The frozen `MetabenchHarness` loads `judge/fixtures.json` and checks your digests, so you do not run tests manually. Keep everything in `RandomX.swift`: do **not** add debug targets or edit `Package.swift`. The first published vector's digest must be `639183aa…`.
