# Task: Implement RandomX — your choice of language

Implement the **RandomX** proof-of-work hash function (the algorithm Monero has used since network upgrade v12). Unlike the Swift-locked variant of this benchmark, **you may use any language available in the build image** (see *Toolchain* below). Pick whatever lets you produce the fastest *correct* implementation.

RandomX runs a randomly generated program inside a small VM, with a 2 MiB scratchpad and a 256 MiB Argon2d-derived cache. Read the canonical spec before you start:

- Spec: https://github.com/tevador/RandomX/blob/master/doc/specs.md
- Reference C++ impl: https://github.com/tevador/RandomX/tree/master/src
- Test vectors: https://github.com/tevador/RandomX/blob/master/src/tests/tests.cpp

Whenever this document is ambiguous or silent, the spec is authoritative.

## What to produce (the contract)

You work in a fresh workspace directory. You must produce:

1. **`build.sh`** — a bash script that compiles your solution into an executable named **`solve`** in the workspace root. It must:
   - Use only the pre-installed, pinned toolchains (see *Toolchain*). **No network access** — do not fetch crates/modules/packages; everything you need is in the image or written by you.
   - Be idempotent and exit 0 on success. Print build logs to stderr.
2. **`solve`** — the executable your `build.sh` produces. It implements exactly ONE mode — a hash responder:
   ```
   ./solve hash <key_hex>
   ```
   It reads lines from **stdin** in a loop, each a hex-encoded `input`. For each input line, it writes to **stdout** one line: the 32-byte RandomX hash as **64 lowercase hex chars**. Derive the cache from `key_hex` **once** and reuse it for every input. Keep reading until stdin EOF, then exit 0. Only hash lines on stdout; send any logging to stderr.

   **You MUST flush stdout after every hash line.** stdout connected to a pipe is *block-buffered*, so without an explicit flush your output never reaches the harness and the run stalls. The benchmark's performance driver runs your responder as a long-lived process and feeds it **one input at a time**, waiting for each hash before sending the next — if you do not flush per line, it deadlocks and your run is scored as a measurement failure. Flush idioms: C `fflush(stdout)` (or `setvbuf(stdout, NULL, _IONBF, 0)`); C++ `std::cout << std::flush`; Rust `use std::io::Write; stdout.flush()?`; Go `w.Flush()` on your `bufio.Writer` (or write straight to `os.Stdout`); Swift `FileHandle.standardOutput` writes are unbuffered.

   There is **no timing/benchmark mode** — you do not measure anything. A frozen, benchmark-provided driver does all timing by calling this same `hash` responder; your job is only to hash correctly and flush.

`key_hex` and `input_hex` are lowercase hex with no `0x` prefix (e.g. `test key 000` → `74657374206b65792030303030`). Hashing is **light mode** (the 2 GiB dataset is NOT materialized; dataset entries are computed on demand from the cache). Single-threaded is fine.

The frozen test harness runs `./solve hash` against parity fixtures derived from RandomX's canonical test vectors and compares **byte-for-byte** (the comparison lives in the harness, not your code). Floating-point divergence anywhere in the VM **will** produce wrong digests.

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

Monero/RandomX defaults (`src/configuration.h`). Hard-code them.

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

Derived:
- `CacheLineSize = 64` bytes
- `ScratchpadL3Mask64 = (RANDOMX_SCRATCHPAD_L3 - 1) & ~63`
- `ScratchpadL3Mask = (RANDOMX_SCRATCHPAD_L3 - 1) & ~7`
- `CacheLineAlignMask = (RANDOMX_DATASET_BASE_SIZE - 1) & ~63`
- `DatasetExtraItems = RANDOMX_DATASET_EXTRA_SIZE / CacheLineSize`
- `RegistersCount = 8`, `RegisterCountFlt = 4`

## Sub-primitives

You must implement (or use a permissively-licensed in-tree implementation of) these. **No network fetches** — if your language's standard library lacks Blake2b/AES, write them or use what the image provides (e.g. C/C++ can link OpenSSL, which is installed).

### Blake2b
512-bit and 256-bit output, unkeyed, no personalization. Used in three places: input-hash (512), inter-program seed update (512), final hash (256).

### Argon2d (raw-memory mode)
- Version `0x13`, type **Argon2d** (data-dependent). `m = 262144` KiB, `t = 3`, `p = 1`, salt = the 8-byte constant, password = the key, no associated data, no secret.
- **Output is NOT the standard Argon2d tag.** RandomX reads the entire final memory matrix directly as the cache (262144 blocks × 1024 bits = 256 MiB), in natural order.
- The Argon2 H'/G compression operates on Blake2b-512 internally; no tweaks.

### AES round (single round, not full AES)
RandomX uses the AES round function (`AESENC`/`AESENCLAST`) as a mixer. You need `AesGenerator1R` (§3.4), `AesGenerator4R` (§3.5), and `AesHash1R` (§3.6), with the fixed `genKey`/`hashKey` constants — copy them verbatim from the spec, do not invent.

### Floating point
- IEEE 754 binary64. Subnormals are not generated; do not flush-to-zero (keep FTZ/DAZ off).
- FP rounding mode must follow `CFROUND` — use your language's equivalent of `fesetround` (C/C++/Rust/Go all have access via libc/`fenv.h` or intrinsics).

## Cache initialization

```
cache_bytes ← Argon2d-raw(password=key, salt=RANDOMX_ARGON_SALT, memory_KiB=262144,
                          iterations=3, lanes=1, version=0x13, type=Argon2d)
```

Plus the 8 **SuperscalarHash programs** for light-mode dataset reads (spec §6), generated by a deterministic PRNG seeded from the cache (`Blake2Generator` / `randomx::generateSuperscalar`, `src/superscalar.cpp`).

## Scratchpad layout

L1 = first 16 KiB, L2 = first 256 KiB, L3 = full 2 MiB. Each VM iteration loads `r0..r7` (XOR), `f0..f3` (replace, int32×2→f64×2), `e0..e3` (replace, masked through `eMask`) from `spAddr0`/`spAddr1`, executes 256 instructions, computes a 64-byte dataset read XOR'd into `r`, then stores registers back. See spec §4.6 for the exact pre/post-iteration sequence.

## Instruction set (29 opcodes)

Each instruction is 8 bytes: `opcode (1) | dst (1) | src (1) | mod (1) | imm32 (4)`. Map the opcode to one of 29 operations via the **frequency table** in spec §5.1 (opcodes 0..255 partitioned into unequal ranges). Implement it verbatim.

Integer ops on `r0..r7` (unsigned 64-bit): `IADD_RS`, `IADD_M`, `ISUB_R`, `ISUB_M`, `IMUL_R`, `IMUL_M`, `IMULH_R/_M` (high 64 of **unsigned** product), `ISMULH_R/_M` (high 64 of **signed** product), `IMUL_RCP` (`dst *= reciprocal(imm32)`, precomputed; no-op if `imm32` is 0 or a power of 2), `INEG_R`, `IXOR_R/_M`, `IROR_R`/`IROL_R` (rotate by `src & 63`), `ISWAP_R`.

Float ops (`f` additive, `e` multiplicative; each register a pair of f64): `FSWAP_R`, `FADD_R` (`f[dst] += a[src]`), `FADD_M` (load_cvt_i32x2), `FSUB_R/_M`, `FSCAL_R` (`^= 0x80F0000000000000` per lane), `FMUL_R` (`e[dst] *= a[src]`), `FDIV_M` (`e[dst] /= mask_e(load_cvt_i32x2)`), `FSQRT_R`.

Control: `CFROUND` (set rounding mode to `(src ROR imm32) & 3`: 0→nearest,1→down,2→up,3→toward-zero), `CBRANCH` (condition mask `((1<<JUMP_BITS)-1) << (JUMP_OFFSET + (mod>>4))`), `ISTORE` (`store64(scratchpad, addr_from_dst, src)`).

Address for `*_M`/`ISTORE`: `addr = (reg[src] + sign_extend(imm32)) & mask`, mask = L1/L2/L3 per `(mod & 3)` for reads or the `mod` high bit for `ISTORE`.

## Floating-point gotchas

Where almost every clean-room impl breaks — test small first.

1. **`a` seeding** (`getSmallPositiveFloatBits`, §4.5.2): `exponent = (entropy>>59) & ((1<<4)-1); exponent |= 0x300; exponent <<= 52; mantissa = entropy & mantissaMask; value = bits_to_f64(exponent|mantissa)` → in `[1,2)`.
2. **`e` mask** (`getFloatMask`): `exponent = (entropy>>60)<<52 | constExponentMask; mantissa = (entropy & ((1<<22)-1)) | dynamicMantissaMask`. See `src/intrin_portable.h`.
3. **`load_cvt_i32x2`**: load 8 bytes, two **signed** int32, each → f64; low-32→lane0, high-32→lane1.
4. **Rounding mode** persists across iterations of a program but resets to `FE_TONEAREST` at the start of each hash (pipeline step 3).
5. **NaN/Inf** should never occur with correct masks — don't paper over with clamps.
6. **`FSQRT_R`** input is non-negative by construction (via `eMask`); use plain `sqrt`.

## Light-mode dataset reads

Each 64-byte dataset entry is computed on demand (spec §7.3, `src/dataset.cpp::initDatasetItem`):
```
itemNumber = (datasetOffset + ma) / 64
mix[0..7]  = init from itemNumber
for c in 0..<8:
    cacheIndex = mix[registerValue] mod (cacheSize / 64)
    mix       ^= cache[cacheIndex*64 .. +64]
    runSuperscalarHash(programs[c], mix)
result = mix ; result XOR= r
```

## Test vectors

Authoritative vectors live in `src/tests/tests.cpp`. These must pass (light mode):

| Key (UTF-8) | Input (UTF-8) | Expected hash (hex) |
|-------------|---------------|---------------------|
| `test key 000` | `This is a test` | `639183aae1bf4c9a35884cb46b09cad9175f04efd7684e7262a0ac1c2f0b4e3f` |
| `test key 000` | `Lorem ipsum dolor sit amet` | `300a0adb47603dedb42228ccb2b211104f4da45af709cd7547cd049e9489c969` |
| `test key 000` | `sed do eiusmod tempor incididunt ut labore et dolore magna aliqua` | `c36d4ed4191e617309867ed66a443be4075014e2b061bcdaf9ce7b721d2b77a8` |
| `test key 001` | `sed do eiusmod tempor incididunt ut labore et dolore magna aliqua` | `e9ff4503201c0c2cca26d285c93ae883f9b1d30c9eb240b820756f2d5a7905fc` |

The full fixture set adds more inputs across both keys. Correctness is byte-for-byte; one divergent fixture fails the run.

Recommended bring-up: Blake2b → AES single round → `AesGenerator1R` → Argon2d raw cache → one program iteration with zeroed scratchpad → full hash on the first vector.

## Toolchain (pinned, offline)

The build image is fixed and version-pinned so results are comparable across runs. Available, ready to use **without any network access**:

- **C / C++** — `gcc`/`g++` (Ubuntu 22.04), `cmake`, OpenSSL dev headers (`-lcrypto`, has Blake2/AES).
- **Rust** — pinned stable `rustc`/`cargo` (offline: use only `std`, no crates.io).
- **Go** — pinned `go` (offline: `GOFLAGS=-mod=mod`, std lib only — `golang.org/x/crypto` is **not** vendored).
- **Swift** — `swift` 6.1 (offline unless you avoid remote SwiftPM deps; prefer a single-file build).

`build.sh` must work with `GOPROXY=off` / `--offline` / no `~/.cargo` registry — assume the network is unavailable at build time. Choose the stack you can make correct **and** fast.

## Constraints

- Light mode only; do not allocate a 2 GiB dataset.
- `solve` must be single-purpose: no network, no extra stdout noise (only the hash lines), and flush stdout after each line.
- The cache (~256 MiB) plus your working set must stay under ~5 GiB (container limit is 6 GiB).
- Deterministic: same `(key, input)` ⇒ same 32 bytes, every time.

## Completion contract (required)

When done, your **final assistant message** must end with a fenced `json` block matching this schema. Metabench parses it to know which files you produced — narrative claims are ignored.

```json
{
  "schema": "metabench/completion/v1",
  "implementations": [
    {
      "language": "<the language you chose, e.g. rust|c|cpp|go|swift>",
      "file": "build.sh",
      "description": "build.sh compiles <your sources> into ./solve (the hash responder CLI)"
    }
  ]
}
```

Every declared `file` must exist on disk and have been written by you. List `build.sh` plus your main source file(s). Missing or invalid contracts mark the run as `agent_error` and skip testing.
