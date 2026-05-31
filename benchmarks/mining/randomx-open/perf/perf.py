#!/usr/bin/env python3
# Frozen performance driver for mining/randomx-open. DO NOT MODIFY.
#
#   perf.py <solve_exe>
#
# Owns ALL timing. The agent (and the reference) provide ONLY a hash responder:
#   <solve_exe> hash <key_hex>   reads input_hex lines on stdin, writes one
#                                64-hex hash line per input (flushing each line).
# This driver pins ONE canonical input at a time against a persistent responder
# process, warms up (absorbing the one-time cache build), then measures steady
# throughput itself. The agent never sees a clock — metabench measures.
#
# Fairness: a RandomX light-mode hash is ~hundreds of ms, which dwarfs the ~µs
# pipe round-trip, so cross-process timing is fair. (This would NOT hold for a
# microsecond-scale kernel — do not reuse this driver for fast workloads.)
#
# Env: METABENCH_OUT (required), METABENCH_PERF_DURATION (default 10),
#      METABENCH_PERF_WARMUP (default 2), METABENCH_PERF_READ_TIMEOUT (steady
#      per-hash, default 60s), METABENCH_PERF_FIRST_TIMEOUT (first hash incl.
#      cache build, default 180s).

import json
import os
import selectors
import subprocess
import sys
import time

CANONICAL_KEY = "test key 000"
CANONICAL_INPUT = "This is a test"
# Sanity vector (light mode); logged, not enforced (run.py owns correctness).
CANONICAL_FIRST_HASH = "639183aae1bf4c9a35884cb46b09cad9175f04efd7684e7262a0ac1c2f0b4e3f"


def die(msg: str, proc=None) -> "NoReturn":
    # Fail loud WITHOUT writing METABENCH_OUT: a missing/!valid result makes the
    # orchestrator raise a measurement error rather than recording a bogus 0 H/s.
    sys.stderr.write(f"[perf] FAIL: {msg}\n")
    if proc is not None:
        try:
            proc.kill()
            proc.wait(timeout=10)
        except Exception:
            pass
    sys.exit(1)


def main() -> int:
    if len(sys.argv) < 2:
        sys.stderr.write("usage: perf.py <solve_exe>\n")
        return 2
    exe = sys.argv[1]
    out_path = os.environ.get("METABENCH_OUT")
    if not out_path:
        sys.stderr.write("METABENCH_OUT env var required\n")
        return 2
    duration = float(os.environ.get("METABENCH_PERF_DURATION", "10"))
    warmup = float(os.environ.get("METABENCH_PERF_WARMUP", "2"))
    steady_timeout = float(os.environ.get("METABENCH_PERF_READ_TIMEOUT", "60"))
    first_timeout = float(os.environ.get("METABENCH_PERF_FIRST_TIMEOUT", "180"))

    key_hex = CANONICAL_KEY.encode().hex()
    input_line = CANONICAL_INPUT.encode().hex().encode() + b"\n"

    try:
        proc = subprocess.Popen(
            [exe, "hash", key_hex],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, bufsize=0,
        )
    except Exception as e:
        die(f"could not spawn {exe}: {e}")

    sel = selectors.DefaultSelector()
    sel.register(proc.stdout.fileno(), selectors.EVENT_READ)
    buf = bytearray()

    def hash_once(timeout: float) -> bytes:
        # Write one input, read exactly one hash line. Deadlock-safe: at most one
        # tiny line is in flight each direction, so neither pipe can fill.
        try:
            proc.stdin.write(input_line)
            proc.stdin.flush()
        except BrokenPipeError:
            die("responder closed stdin (process died early)", proc)
        deadline = time.monotonic() + timeout
        while True:
            nl = buf.find(b"\n")
            if nl >= 0:
                line = bytes(buf[:nl])
                del buf[: nl + 1]
                return line
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                die(
                    f"timed out after {timeout:.0f}s waiting for a hash line — "
                    f"the responder must fflush(stdout) after each line",
                    proc,
                )
            if not sel.select(timeout=remaining):
                continue
            try:
                chunk = os.read(proc.stdout.fileno(), 65536)
            except OSError as e:
                die(f"read error: {e}", proc)
            if not chunk:
                die("responder produced EOF mid-stream (process died)", proc)
            buf.extend(chunk)

    def validated(line: bytes) -> str:
        s = line.decode("ascii", "replace").strip()
        if len(s) != 64 or any(c not in "0123456789abcdef" for c in s):
            die(f"protocol violation: expected 64 lowercase hex chars, got {s!r}", proc)
        return s

    # Warmup — absorbs the one-time cache build (first hash gets a larger budget).
    first = validated(hash_once(first_timeout))
    sys.stderr.write(f"[perf] first_hash={first}\n")
    if first != CANONICAL_FIRST_HASH:
        sys.stderr.write(
            f"[perf] WARNING: first hash != canonical {CANONICAL_FIRST_HASH} "
            f"(perf of a non-canonical responder; correctness is judged by the test harness)\n"
        )
    warm_end = time.monotonic() + warmup
    while time.monotonic() < warm_end:
        validated(hash_once(steady_timeout))

    # Measurement — bucket throughput into ~1s samples.
    samples = []
    total = 0
    measure_start = time.monotonic()
    measure_end = measure_start + duration
    bucket_start = measure_start
    bucket = 0
    while time.monotonic() < measure_end:
        validated(hash_once(steady_timeout))
        total += 1
        bucket += 1
        be = time.monotonic() - bucket_start
        if be >= 1.0:
            samples.append(bucket / be)
            bucket = 0
            bucket_start = time.monotonic()
    elapsed = time.monotonic() - measure_start
    hps = total / elapsed if elapsed > 0 else 0.0

    try:
        proc.stdin.close()
        proc.wait(timeout=10)
    except Exception:
        try:
            proc.kill()
        except Exception:
            pass

    result = {
        "hashes_per_second": hps,
        "wall_clock_seconds": elapsed,
        "threads": 1,
        "duration_seconds": duration,
        "warmup_seconds": warmup,
        "total_hashes": total,
        "samples": samples,
    }
    with open(out_path, "w") as f:
        json.dump(result, f, indent=2)
    sys.stderr.write(f"[perf] H/s={hps:.4f} total={total} elapsed={elapsed:.2f}s\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
