# Task: Iterated SHA-256 — Node.js (example benchmark)

This is a **minimal example benchmark** that demonstrates metabench's per-benchmark
Docker toolchain. The task is intentionally tiny; the point is the pipeline (build
in a pinned Node.js image → parity test → throughput vs. a reference). You may use
the Node.js standard library (`crypto`).

## The kernel

For a `key` and an `input` (both given as lowercase hex), compute:

```
d = SHA256(key_bytes || input_bytes)        # round 1
repeat K - 1 times:  d = SHA256(d)           # rounds 2..K
output = lowercase_hex(d)                     # 32 bytes -> 64 hex chars
```

with **K = 4096** total SHA-256 rounds. `||` is byte concatenation. An empty input
(`input_hex == ""`) means `d = SHA256(key_bytes)` on round 1.

## What to produce (the contract)

You work in a fresh workspace directory. You must produce:

1. **`build.sh`** — a bash script that produces an executable named **`solve`** in
   the workspace root, and exits 0. No network access. For an interpreted language
   the simplest `build.sh` just writes a `solve` wrapper and `chmod +x`es it, e.g.:
   ```bash
   cat > solve <<'EOF'
   #!/usr/bin/env node
   ... your implementation ...
   EOF
   chmod +x solve
   ```
2. **`solve`** — the executable, implementing exactly ONE mode, a hash responder:
   ```
   ./solve hash <key_hex>
   ```
   Read lines from **stdin** in a loop, each a hex-encoded `input`. For each line,
   write to **stdout** one line: the 64-lowercase-hex iterated digest. Keep reading
   until EOF, then exit 0. Only digest lines on stdout; logging goes to stderr.

   **Deliver each line promptly.** The perf driver feeds one input at a time and
   waits for each reply before sending the next, so a fully buffered stdout would
   deadlock. `readline` over stdin plus `process.stdout.write(line + "\n")` per
   reply is sufficient (Node flushes pipe writes on the event loop).

`key_hex` / `input_hex` are lowercase hex, no `0x` (e.g. `"abc"` → `616263`).

## Toolchain

The build image is `node:22-slim` (pinned). Node.js 22 + its standard library are
available; no network at build time. Single-threaded is fine.

## How you are scored

- **Correctness** — `./solve hash` is run against shared parity fixtures and
  compared byte-for-byte. One wrong digest fails that vector.
- **Performance** — a frozen driver times your responder's replies/sec against a
  reference Node implementation in the same image. The meaningful number is the
  **ratio** (≈ 1.0× is expected here); absolute H/s is IPC-bound, not a real hash
  rate.

## Completion contract (required)

Your **final assistant message** must end with a fenced `json` block matching this
schema. metabench parses it to know which files you produced — narrative claims are
ignored. Every declared `file` must exist and have been written by you.

```json
{
  "schema": "metabench/completion/v1",
  "implementations": [
    {
      "language": "javascript",
      "file": "build.sh",
      "description": "build.sh emits ./solve, the iterated-SHA-256 hash responder"
    }
  ]
}
```
