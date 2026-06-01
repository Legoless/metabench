# syntax=docker/dockerfile:1
# Image for the mining/randomx benchmark.
#
# Two stages so the agent's Swift code never runs alongside the reference:
#   * agent     — Swift toolchain (+ git for SwiftPM checkouts) + python3 (for the
#                 judge step). The agent's MetabenchHarness/MetabenchPerf build and
#                 run here. It must NOT contain the reference perf driver.
#   * reference — `agent` plus the canonical tevador/RandomX C++ library and the
#                 metabench reference perf driver (/opt/rxref/rxperf), used ONLY to
#                 measure the Linux reference baseline (MiningKit is Apple-only and
#                 does not build on Linux). The agent's code never runs here.
# Rebuild only when the toolchain pin, RANDOMX_TAG, or rxperf.cpp changes.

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

# --- Reference perf baseline (the agent's code never runs in this stage) ---
FROM agent AS reference
RUN apt-get update \
 && apt-get install -y --no-install-recommends cmake g++ make \
 && rm -rf /var/lib/apt/lists/*

# Build the canonical RandomX C++ reference library (pinned tag).
ARG RANDOMX_TAG=v1.2.1
RUN git clone --branch ${RANDOMX_TAG} --depth 1 https://github.com/tevador/RandomX /tmp/RandomX \
 && cmake -S /tmp/RandomX -B /tmp/RandomX/build -DCMAKE_BUILD_TYPE=Release \
 && cmake --build /tmp/RandomX/build --target randomx -j "$(nproc)" \
 && mkdir -p /opt/rxref \
 && cp /tmp/RandomX/build/librandomx.a /opt/rxref/ \
 && cp /tmp/RandomX/src/randomx.h /opt/rxref/

# Compile the metabench reference perf driver against librandomx (static link).
COPY reference/cpp/rxperf.cpp /opt/rxref/rxperf.cpp
RUN g++ -O2 -std=c++11 -pthread -I/opt/rxref /opt/rxref/rxperf.cpp /opt/rxref/librandomx.a -o /opt/rxref/rxperf \
 && rm -rf /tmp/RandomX /opt/rxref/rxperf.cpp
