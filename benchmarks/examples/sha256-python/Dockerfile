# syntax=docker/dockerfile:1
# Example image — Python toolchain. The agent implements the iterated-SHA-256
# kernel (prompt.md) in Python; tests + perf run in here. python3 (the image's own
# interpreter) also runs the shared metabench drivers (_shared/run.py, perf.py).
FROM python:3.12-slim

RUN mkdir -p /workspace /benchmark /_shared /out
WORKDIR /benchmark
CMD ["/bin/bash"]
