# syntax=docker/dockerfile:1
# Image for the saystack/pluralize benchmark.
#
# A single stage suffices: the reference baseline (the unmodified Saystack
# Pluralize.swift) is NOT baked into the image — it lives in the benchmark dir and
# is mounted at grade time. Isolation comes from the mount profile: the respond /
# agent-perf stages mask /benchmark/reference and run --network=none, so the
# agent's code never sees the baseline or the answer key.
#
# No SwiftPM dependencies (Pluralize is Foundation-only), so the grade-time
# `swift build` is fully offline. python3 is for the trusted judge step.
# Rebuild only when the Swift toolchain pin changes.

FROM swift:6.1-jammy

RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates python3 \
 && rm -rf /var/lib/apt/lists/*

# Run-time mount points + an image-local, writable SwiftPM home (so an alien-uid
# workspace mount cannot break local resolution of the no-dependency package).
RUN mkdir -p /workspace /benchmark /_shared /out /pkgcache
ENV SWIFTPM_HOME=/pkgcache

WORKDIR /benchmark
CMD ["/bin/bash"]
