# syntax=docker/dockerfile:1
# Example image - Ruby toolchain.
FROM ruby:3.3-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 \
 && rm -rf /var/lib/apt/lists/*

RUN mkdir -p /workspace /benchmark /out
WORKDIR /benchmark
CMD ["/bin/bash"]
