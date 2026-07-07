# syntax=docker/dockerfile:1
FROM swift:6.1-jammy
RUN --mount=type=bind,source=workspace,target=/workspace,ro cd /workspace && swift package resolve --scratch-path /tmp/swiftpm-build && rm -rf /tmp/swiftpm-build
