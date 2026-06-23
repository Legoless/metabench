# syntax=docker/dockerfile:1
# Example image - Node.js toolchain.
FROM node:22-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 \
 && rm -rf /var/lib/apt/lists/*

RUN mkdir -p /workspace /benchmark /out
WORKDIR /benchmark
CMD ["/bin/bash"]
