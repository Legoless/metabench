# syntax=docker/dockerfile:1
ARG BASE_IMAGE
FROM ${BASE_IMAGE}

# Pinned Cursor Agent package. Metabench passes CLI_VERSION from harness.json;
# the default matches that pin when the build-arg is absent.
ARG CLI_VERSION=2026.10.01-e373342

RUN set -eux; \
    need_node=0; \
    command -v node >/dev/null 2>&1 || need_node=1; \
    need_pkgs=""; \
    command -v curl >/dev/null 2>&1 || need_pkgs="$need_pkgs curl"; \
    command -v tar >/dev/null 2>&1 || need_pkgs="$need_pkgs tar"; \
    command -v bash >/dev/null 2>&1 || need_pkgs="$need_pkgs bash"; \
    if [ -n "$need_pkgs" ] || [ "$need_node" = 1 ]; then \
      if ! command -v apt-get >/dev/null 2>&1; then \
        echo "metabench: cursor harness needs node${need_pkgs}; install them in a non-apt benchmark base image" >&2; \
        exit 1; \
      fi; \
      apt-get update; \
      apt-get install -y --no-install-recommends ca-certificates $need_pkgs; \
      if [ "$need_node" = 1 ]; then \
        curl -fsSL https://deb.nodesource.com/setup_22.x | bash -; \
        apt-get install -y --no-install-recommends nodejs; \
      fi; \
      rm -rf /var/lib/apt/lists/*; \
    fi; \
    arch=$(uname -m); \
    case "$arch" in \
      x86_64|amd64) plat=x64 ;; \
      aarch64|arm64) plat=arm64 ;; \
      *) echo "metabench: unsupported architecture for cursor CLI: $arch" >&2; exit 1 ;; \
    esac; \
    mkdir -p /opt/cursor-agent; \
    curl -fsSL "https://downloads.cursor.com/lab/${CLI_VERSION}/linux/${plat}/agent-cli-package.tar.gz" \
      | tar --strip-components=1 -xz -C /opt/cursor-agent; \
    chmod -R a+rX /opt/cursor-agent; \
    ln -sf /opt/cursor-agent/cursor-agent /usr/local/bin/cursor-agent; \
    ln -sf /opt/cursor-agent/cursor-agent /usr/local/bin/agent; \
    cursor-agent --version

COPY run.mjs /usr/local/bin/metabench-cursor
RUN chmod 0755 /usr/local/bin/metabench-cursor
