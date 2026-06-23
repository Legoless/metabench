# syntax=docker/dockerfile:1
# Image for the saystack/pluralize benchmark.

FROM swift:6.1-jammy

RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates python3 \
 && rm -rf /var/lib/apt/lists/*

RUN mkdir -p /workspace /benchmark /out /pkgcache
ENV SWIFTPM_HOME=/pkgcache
WORKDIR /benchmark
CMD ["/bin/bash"]
