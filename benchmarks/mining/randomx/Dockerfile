# syntax=docker/dockerfile:1
# Image for the mining/randomx benchmark.

FROM swift:6.1-jammy AS agent

RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates python3 \
 && rm -rf /var/lib/apt/lists/*

RUN mkdir -p /opt/dep-warm/Sources/Solution /opt/dep-warm/Sources/MetabenchHarness \
 && : > /opt/dep-warm/Sources/Solution/empty.swift \
 && printf 'print("")\n' > /opt/dep-warm/Sources/MetabenchHarness/main.swift
COPY workspace/swift/Package.swift workspace/swift/Package.resolved /opt/dep-warm/
RUN cd /opt/dep-warm && swift package resolve && rm -rf .build .swiftpm

RUN mkdir -p /workspace /benchmark /out /pkgcache
ENV SWIFTPM_HOME=/pkgcache
WORKDIR /benchmark
CMD ["/bin/bash"]
