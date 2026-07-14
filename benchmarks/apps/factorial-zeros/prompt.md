# Task: Trailing zeros of N! (APPS-style, Node.js)

A small competitive-programming-style task. Read integers from **stdin**, one per
line. For each `N` (with `0 ≤ N ≤ 1_000_000_000`), print on its own line the number
of **trailing zeros** in `N!` (N factorial).

Example: `N = 25` → `25!` ends in `6` zeros, so print `6`.

> Note: computing `N!` directly overflows for large `N`. The number of trailing
> zeros equals `floor(N/5) + floor(N/25) + floor(N/125) + …` (sum of `floor(N/5^k)`
> for `k ≥ 1`).

## What to produce (the contract)

You work in a fresh workspace directory. You must produce:

1. **`build.sh`** — a bash script that produces an executable named **`solve`** in
   the workspace root, and exits 0. No network access. For Node the simplest
   `build.sh` writes a `solve` wrapper and `chmod +x`es it, e.g.:
   ```bash
   cat > solve <<'EOF'
   #!/usr/bin/env node
   ... your implementation ...
   EOF
   chmod +x solve
   ```
2. **`solve`** — the executable. Read lines from **stdin** until EOF; for each line
   (an integer `N`) write exactly one line to **stdout**: the trailing-zero count as
   a decimal integer. Only answer lines on stdout; logging goes to stderr.

## Toolchain

The image is `node:22-slim` (pinned). Node.js 22 + its standard library are
available; no network at build time. `BigInt` is available.

## How you are scored

- **completion** — *Strict Accuracy*: `1.0` only if every hidden I/O test passes,
  else `0.0`.
- **score** — *Test Case Average*: the percentage of hidden I/O tests your `solve`
  answered correctly (a continuous quality signal, so a near-miss still ranks).
