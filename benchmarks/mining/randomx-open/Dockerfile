# syntax=docker/dockerfile:1
# Pinned multi-toolchain image for mining/randomx-open.
#
# The agent may implement RandomX in C, C++, Rust, Go, or Swift; every toolchain
# here is version-pinned so results are reproducible and comparable across runs.
# The agent's build runs OFFLINE (no package fetches) — std libs + OpenSSL only.
#
# Also carries the canonical tevador/RandomX C++ reference RESPONDER
# (/opt/rxref/rx_ref_solve) and the frozen perf driver (/opt/rxref/perf.py). The
# driver times the agent's `solve` and this reference responder with byte-identical
# code (see perf/perf.py, perf/run-reference-perf.sh).
# Rebuild when a pinned version, rx_ref_solve.cpp, or perf.py changes.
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

# --- Canonical RandomX C++ reference responder (pinned) + frozen perf driver ---
ARG RANDOMX_TAG=v1.2.1
RUN git clone --branch ${RANDOMX_TAG} --depth 1 https://github.com/tevador/RandomX /tmp/RandomX \
 && cmake -S /tmp/RandomX -B /tmp/RandomX/build -DCMAKE_BUILD_TYPE=Release \
 && cmake --build /tmp/RandomX/build --target randomx -j "$(nproc)" \
 && mkdir -p /opt/rxref \
 && cp /tmp/RandomX/build/librandomx.a /opt/rxref/ \
 && cp /tmp/RandomX/src/randomx.h /opt/rxref/
COPY reference/cpp/rx_ref_solve.cpp /opt/rxref/rx_ref_solve.cpp
RUN g++ -O2 -std=c++11 -pthread -I/opt/rxref /opt/rxref/rx_ref_solve.cpp /opt/rxref/librandomx.a -o /opt/rxref/rx_ref_solve \
 && rm -rf /tmp/RandomX /opt/rxref/rx_ref_solve.cpp
# Frozen perf driver, image-pinned so agent + reference run byte-identical timing
# code and a driver change invalidates the cached reference perf via the image id.
COPY perf/perf.py /opt/rxref/perf.py

# Run-time mount points.
RUN mkdir -p /workspace /benchmark /_shared /out
# Image-local SwiftPM cache (if the agent picks Swift with a single-file build).
ENV SWIFTPM_HOME=/pkgcache

WORKDIR /benchmark
CMD ["/bin/bash"]
