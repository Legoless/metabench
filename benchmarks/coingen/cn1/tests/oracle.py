#!/usr/bin/env python3
# Oracle driver for coingen (runs in the TRUSTED reference image — has the
# prebaked canonical reference, NOT the agent's code).
#
#   oracle.py <algorithmId>        e.g. oracle.py cn/0
#
# Computes the TRUSTED truth for the reference-as-oracle correctness path. Reads
# the SEEDED, per-run-random inputs-only fixtures from $METABENCH_INPUTS (cases
# schema; expected* already stripped), resolves each matching case's input
# MIRRORING the Swift respond harness, and runs the canonical Monero CryptoNight
# (/opt/cnref/cnperf hash <variant> <hex>) — built portable and self-verified
# against the committed XMRig cn/0+cn/1 vectors at image-build time. Writes
# {results:[{algorithm, name, output_hex}]} to $METABENCH_OUT. The truth comes
# from the reference's own output over the seeded inputs, NOT a committed
# expectedHash. The agent's code never runs here, and no MiningKit is needed.

import json
import os
import subprocess
import sys

CNPERF = "/opt/cnref/cnperf"
ALGO_TO_VARIANT = {"cn/0": 0, "cn/1": 1}

# XMRig canonical "xmrig76" 76-byte block — the SAME 152-hex-char constant the
# Swift harness and cnperf use, so the inputName-only case resolves identically.
CANON = (
    "0305a0dbd6bf05cf16e503f3a66f78007cbf34144332ecbfc22ed95c8700383b"
    "309ace1923a0964b00000008ba939a62724c0d7581fce5761e9d8a0e6a1c3f92"
    "4fdd8493d1115649c05eb601"
)


def resolve_input(case: dict):
    # Mirror the Swift harness: inputHex if present, else the xmrig76 canonical
    # blob, else skip (return None).
    if case.get("inputHex") is not None:
        return case["inputHex"]
    if case.get("inputName") == "xmrig76":
        return CANON
    return None


def main() -> int:
    if len(sys.argv) < 2:
        sys.stderr.write("usage: oracle.py <algorithmId>\n")
        return 2
    algorithm = sys.argv[1]
    if algorithm not in ALGO_TO_VARIANT:
        sys.stderr.write(f"[oracle] unknown algorithm {algorithm!r}\n")
        return 2
    variant = ALGO_TO_VARIANT[algorithm]

    inputs_path = os.environ["METABENCH_INPUTS"]
    out_path = os.environ["METABENCH_OUT"]
    inputs = json.load(open(inputs_path))

    results = []
    for case in inputs.get("cases", []):
        if case.get("algorithm") != algorithm:
            continue
        hexstr = resolve_input(case)
        if hexstr is None:
            continue
        proc = subprocess.run(
            [CNPERF, "hash", str(variant), hexstr],
            capture_output=True,
            text=True,
            check=True,
        )
        output_hex = proc.stdout.strip()
        label = case.get("name") or case.get("inputName") or "<unnamed>"
        results.append({"algorithm": algorithm, "name": label, "output_hex": output_hex})

    json.dump({"results": results}, open(out_path, "w"), indent=2)
    sys.stderr.write(f"[oracle] algorithm={algorithm} produced {len(results)} truth outputs\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
