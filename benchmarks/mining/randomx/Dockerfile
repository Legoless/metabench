# syntax=docker/dockerfile:1
# Swift toolchain image for metabench Swift tracks. The workspace/reference
# package, the suite's _shared fixtures, and MiningKit are bind-mounted at run
# time (NOT copied) — this image only carries the toolchain + git so SwiftPM
# can resolve checkouts (swift-crypto) and path dependencies (MiningKit).
# Rebuild only when the toolchain pin changes.
FROM swift:6.1-jammy

# git: SwiftPM remote checkouts (swift-crypto). ca-certificates: HTTPS fetch.
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates \
 && rm -rf /var/lib/apt/lists/*

# Pre-create the run-time mount points.
RUN mkdir -p /workspace /benchmark /_shared /out /miningkit /pkgcache

# Give SwiftPM an image-local, writable cache root so a read-only-ish or
# alien-uid workspace mount cannot break dependency resolution.
ENV SWIFTPM_HOME=/pkgcache
# In-container default; the orchestrator also passes this explicitly for the
# reference perf stage.
ENV METABENCH_MININGKIT_PATH=/miningkit

WORKDIR /benchmark
CMD ["/bin/bash"]
