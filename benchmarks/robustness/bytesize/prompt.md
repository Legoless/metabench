# Task: Decimal byte-size formatter (Node.js)

Implement a formatter with an **exact** spec. Read non-negative integers from
**stdin**, one per line (each `0 ≤ n ≤ 10^18`, so use `BigInt`). For each, print
one line: the byte count formatted per the rules below.

## The spec (follow it exactly)

Units are **decimal** (factor **1000**), in order:
`B, kB, MB, GB, TB, PB`.

1. Pick the unit. Let `i` be the largest index in `0..5` such that
   `n ≥ 1000^i`, i.e. divide by 1000 while the result stays `≥ 1000`, but never go
   past `PB` (`i` is capped at `5`).
2. **If the unit is `B`** (`i == 0`, i.e. `n < 1000`): print the integer followed by
   `" B"`. Examples: `0` → `0 B`, `999` → `999 B`.
3. **Otherwise**: let `value = n / 1000^i`. Round `value` to **exactly one decimal
   place**, rounding **half up** (ties round away from zero). Print the result with
   **exactly one digit after the decimal point**, a single space, then the unit.
   Examples: `1500` → `1.5 kB`, `1000` → `1.0 kB`, `1450` → `1.5 kB`.
4. **Carry.** If rounding makes `value` reach `1000.0` and the unit is not already
   `PB`, move up one unit and re-round. Example: `999960` → `0.99996 MB` rounds to
   `1.0 MB` (not `1000.0 kB`).
5. At `PB` (the largest unit) there is no carry: the value may exceed `1000`.
   Example: `10^18` → `1000.0 PB`.

Exactly one space between the number and the unit. No thousands separators.

> Tip: `1000^i` and `n·10` exceed 53-bit floats for large `n`; do the rounding in
> integer/BigInt arithmetic to stay exact.

## What to produce (the contract)

You work in a fresh workspace directory. You must produce:

1. **`build.sh`** — a bash script that produces an executable named **`solve`** in
   the workspace root, and exits 0. No network access. For Node the simplest
   `build.sh` writes a `solve` wrapper and `chmod +x`es it.
2. **`solve`** — the executable. Read lines from **stdin** until EOF; for each line
   write exactly one formatted line to **stdout**. Only answer lines on stdout;
   logging goes to stderr.

## Toolchain

The image is `node:22-slim` (pinned). Node.js 22 + its standard library are
available; no network at build time. `BigInt` is available.

## How you are scored

- **completion** — the fraction of the **core** happy-path cases your `solve` gets
  right (basic B/kB/MB values).
- **score** — the percentage of a large hidden **edge-case** battery (unit
  boundaries, half-up ties, unit carry, values up to `10^18`) your `solve` gets
  right. A solution that nails the happy path but botches rounding or overflow
  scores high completion but a lower quality score.
