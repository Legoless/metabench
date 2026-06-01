# syntax=docker/dockerfile:1
# Image for the coingen/cn1 benchmark.
#
# Two stages so the agent's Swift code never runs alongside the reference:
#   * agent     — Swift toolchain (+ git for SwiftPM) + python3 (the judge step).
#                 SwiftPM deps are pre-resolved so the agent's build inside an
#                 isolated, --network=none container is fully offline. NO reference.
#   * reference — `agent` plus the canonical Monero CryptoNight (cn/0 + cn/1) built
#                 portable (soft-AES) into /opt/cnref/cnperf — the perf baseline.
#                 The agent's code never runs in this stage.
# Rebuild only when the toolchain pin or MONERO_TAG changes.

FROM swift:6.1-jammy AS agent

RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates python3 \
 && rm -rf /var/lib/apt/lists/*

# Pre-resolve the workspace's SwiftPM dependencies (using the committed
# Package.resolved pins) so the agent's build at run time — inside an isolated,
# --network=none container — is fully offline.
RUN mkdir -p /opt/dep-warm/Sources/Solution /opt/dep-warm/Sources/MetabenchHarness /opt/dep-warm/Sources/MetabenchPerf \
 && : > /opt/dep-warm/Sources/Solution/empty.swift \
 && printf 'print("")\n' > /opt/dep-warm/Sources/MetabenchHarness/main.swift \
 && printf 'print("")\n' > /opt/dep-warm/Sources/MetabenchPerf/main.swift
COPY workspace/swift/Package.swift workspace/swift/Package.resolved /opt/dep-warm/
RUN cd /opt/dep-warm && swift package resolve && rm -rf .build .swiftpm

RUN mkdir -p /workspace /benchmark /_shared /out /miningkit /pkgcache
ENV SWIFTPM_HOME=/pkgcache
ENV METABENCH_MININGKIT_PATH=/miningkit
WORKDIR /benchmark
CMD ["/bin/bash"]

# --- Reference perf baseline (the agent's code never runs in this stage) ---
FROM agent AS reference
RUN apt-get update \
 && apt-get install -y --no-install-recommends build-essential \
 && rm -rf /var/lib/apt/lists/*
COPY reference/cpp /opt/cnref-src
RUN bash /opt/cnref-src/build-cnref.sh
