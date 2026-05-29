# syntax=docker/dockerfile:1
# Image for the mining/randomx benchmark.
#
# Carries two things:
#  1. The Swift toolchain (+ git) for the AGENT's test/perf. The agent's
#     workspace and the suite's _shared fixtures are bind-mounted at run time —
#     NOT copied — so SwiftPM resolves swift-crypto in-container.
#  2. The canonical tevador/RandomX C++ library + a tiny perf driver
#     (/opt/rxref/rxperf) used as the Linux REFERENCE perf baseline, because
#     MiningKit (Apple-only) does not build on Linux. See perf/run-reference-perf.sh.
# Rebuild only when the toolchain pin, RANDOMX_TAG, or rxperf.cpp changes.
FROM swift:6.1-jammy

# git/ca-certificates: SwiftPM remote checkouts. cmake/g++/make: build librandomx + rxperf.
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates cmake g++ make \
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

# Pre-create the run-time mount points.
RUN mkdir -p /workspace /benchmark /_shared /out /miningkit /pkgcache

# Image-local, writable SwiftPM cache so an alien-uid workspace mount cannot
# break dependency resolution.
ENV SWIFTPM_HOME=/pkgcache
ENV METABENCH_MININGKIT_PATH=/miningkit

WORKDIR /benchmark
CMD ["/bin/bash"]
