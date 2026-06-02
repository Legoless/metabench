# syntax=docker/dockerfile:1
# Image for the mining/randomx benchmark.
#
# Two stages so the agent's Swift code never runs alongside the reference:
#   * agent     — Swift toolchain (+ git for SwiftPM checkouts) + python3 (for the
#                 judge step). The agent's MetabenchHarness/MetabenchPerf build and
#                 run here.
#   * reference — measures the Swift-vs-Swift perf baseline: MiningKit's RandomX
#                 (rx/0, light mode), built at perf time from the MiningKit checkout
#                 mounted read-only at /miningkit. MiningKit's Linux backend builds
#                 on swift:6.1-jammy, so the baseline is Swift, not C++. Nothing
#                 reference-specific is baked in — the stage is identical to `agent`
#                 and exists only to keep docker.reference_target meaningful. The
#                 agent's code never runs in the reference stage.
# Rebuild only when the toolchain pin or the workspace's SwiftPM deps change.

FROM swift:6.1-jammy AS agent

# git/ca-certificates: SwiftPM remote checkouts. python3: the trusted judge step.
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates python3 \
 && rm -rf /var/lib/apt/lists/*

# Pre-resolve the workspace's SwiftPM dependencies into the image's repository
# cache (using the committed Package.resolved pins) so the agent's build at run
# time — which happens inside an isolated, `--network=none` container — is fully
# offline. A throwaway package with the same manifest warms the global cache.
RUN mkdir -p /opt/dep-warm/Sources/Solution /opt/dep-warm/Sources/MetabenchHarness /opt/dep-warm/Sources/MetabenchPerf \
 && : > /opt/dep-warm/Sources/Solution/empty.swift \
 && printf 'print("")\n' > /opt/dep-warm/Sources/MetabenchHarness/main.swift \
 && printf 'print("")\n' > /opt/dep-warm/Sources/MetabenchPerf/main.swift
COPY workspace/swift/Package.swift workspace/swift/Package.resolved /opt/dep-warm/
RUN cd /opt/dep-warm && swift package resolve && rm -rf .build .swiftpm

# Run-time mount points + image-local, writable SwiftPM cache (so an alien-uid
# workspace mount cannot break dependency resolution).
RUN mkdir -p /workspace /benchmark /_shared /out /miningkit /pkgcache
ENV SWIFTPM_HOME=/pkgcache
ENV METABENCH_MININGKIT_PATH=/miningkit

WORKDIR /benchmark
CMD ["/bin/bash"]

# --- Reference perf baseline: MiningKit Swift, built at perf time from /miningkit ---
# Identical to `agent` (same Swift toolchain + warmed swift-crypto/swift-asn1
# cache, whose pins match the reference package). The reference Solution wraps
# MiningKit, which the runner mounts read-only at /miningkit and compiles offline
# at perf time — nothing reference-specific is baked into the image, and the
# agent's code never runs in this stage.
FROM agent AS reference
