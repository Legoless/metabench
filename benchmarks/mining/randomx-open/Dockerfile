# syntax=docker/dockerfile:1
# Pinned multi-toolchain image for mining/randomx-open.

FROM swift:6.1-jammy AS agent

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      git ca-certificates curl cmake g++ make pkg-config libssl-dev python3 xxd \
 && rm -rf /var/lib/apt/lists/*

ARG RUST_VERSION=1.83.0
ENV RUSTUP_HOME=/usr/local/rustup CARGO_HOME=/usr/local/cargo
ENV PATH=/usr/local/cargo/bin:$PATH
RUN curl --proto '=https' --tlsv1.2 -fsSL https://sh.rustup.rs \
      | sh -s -- -y --default-toolchain ${RUST_VERSION} --profile minimal --no-modify-path \
 && rustc --version && cargo --version

ARG GO_VERSION=1.23.4
RUN curl -fsSL https://go.dev/dl/go${GO_VERSION}.linux-arm64.tar.gz | tar -C /usr/local -xz \
 && /usr/local/go/bin/go version
ENV PATH=/usr/local/go/bin:$PATH
ENV GOFLAGS=-mod=mod GOPROXY=off GOTOOLCHAIN=local

RUN mkdir -p /workspace /benchmark /out /pkgcache
ENV SWIFTPM_HOME=/pkgcache
WORKDIR /benchmark
CMD ["/bin/bash"]
