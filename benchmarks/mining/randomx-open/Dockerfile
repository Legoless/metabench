# syntax=docker/dockerfile:1
# Pinned multi-toolchain image for mining/randomx-open.
#
# The agent may implement RandomX in C, C++, Rust, Go, or Swift; every toolchain
# here is version-pinned so results are reproducible and comparable across runs.
# The agent's build runs OFFLINE (no package fetches) — std libs + OpenSSL only.
#
# Also carries the canonical tevador/RandomX C++ reference perf driver
# (/opt/rxref/rxperf), the Linux perf baseline (see perf/run-reference-perf.sh).
# Rebuild only when a pinned version or rxperf.cpp changes.
FROM swift:6.1-jammy

# Base build tooling + OpenSSL (C/C++ Blake2/AES) + python3 (harness driver).
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      git ca-certificates curl cmake g++ make pkg-config libssl-dev python3 xxd \
 && rm -rf /var/lib/apt/lists/*

# --- Rust (pinned, minimal profile) ---
ARG RUST_VERSION=1.83.0
ENV RUSTUP_HOME=/usr/local/rustup CARGO_HOME=/usr/local/cargo
ENV PATH=/usr/local/cargo/bin:$PATH
RUN curl --proto '=https' --tlsv1.2 -fsSL https://sh.rustup.rs \
      | sh -s -- -y --default-toolchain ${RUST_VERSION} --profile minimal --no-modify-path \
 && rustc --version && cargo --version

# --- Go (pinned) ---
ARG GO_VERSION=1.23.4
RUN curl -fsSL https://go.dev/dl/go${GO_VERSION}.linux-arm64.tar.gz | tar -C /usr/local -xz \
 && /usr/local/go/bin/go version
ENV PATH=/usr/local/go/bin:$PATH
# Offline Go builds by default (agent uses std lib only).
ENV GOFLAGS=-mod=mod GOPROXY=off GOTOOLCHAIN=local

# --- Canonical RandomX C++ reference (pinned) + perf driver ---
ARG RANDOMX_TAG=v1.2.1
RUN git clone --branch ${RANDOMX_TAG} --depth 1 https://github.com/tevador/RandomX /tmp/RandomX \
 && cmake -S /tmp/RandomX -B /tmp/RandomX/build -DCMAKE_BUILD_TYPE=Release \
 && cmake --build /tmp/RandomX/build --target randomx -j "$(nproc)" \
 && mkdir -p /opt/rxref \
 && cp /tmp/RandomX/build/librandomx.a /opt/rxref/ \
 && cp /tmp/RandomX/src/randomx.h /opt/rxref/
COPY reference/cpp/rxperf.cpp /opt/rxref/rxperf.cpp
RUN g++ -O2 -std=c++11 -pthread -I/opt/rxref /opt/rxref/rxperf.cpp /opt/rxref/librandomx.a -o /opt/rxref/rxperf \
 && rm -rf /tmp/RandomX /opt/rxref/rxperf.cpp

# Run-time mount points.
RUN mkdir -p /workspace /benchmark /_shared /out
# Image-local SwiftPM cache (if the agent picks Swift with a single-file build).
ENV SWIFTPM_HOME=/pkgcache

WORKDIR /benchmark
CMD ["/bin/bash"]
