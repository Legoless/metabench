# syntax=docker/dockerfile:1
# Example image — Ruby toolchain. The agent implements the iterated-SHA-256 kernel
# (prompt.md) in Ruby; tests + perf run in here. python3 runs the shared metabench
# drivers (_shared/run.py, perf.py) — the harness language is independent of the
# solution language.
FROM ruby:3.3-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 \
 && rm -rf /var/lib/apt/lists/*

RUN mkdir -p /workspace /benchmark /_shared /out
WORKDIR /benchmark
CMD ["/bin/bash"]
