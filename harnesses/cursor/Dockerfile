# syntax=docker/dockerfile:1
ARG BASE_IMAGE
FROM ${BASE_IMAGE}

# Pinned Cursor Agent package. Metabench passes CLI_VERSION from harness.json;
# the default matches that pin when the build-arg is absent.
# The Cursor agent CLI is not on a package registry and Cursor publishes no
# checksums, so cli_sha below is the sha256 of each pinned tarball. Bumping
# CLI_VERSION needs new digests: a mismatch fails the build before tar runs.
# UNPINNED_SHA256_PLACEHOLDER_REPLACE_WITH_64_HEX_DIGEST marks a digest not yet
# recorded; the image refuses to download or run the CLI while it is set.
ARG CLI_VERSION=2026.10.01-e373342

RUN set -eux; \
    need_node=0; \
    command -v node >/dev/null 2>&1 || need_node=1; \
    need_pkgs=""; \
    command -v curl >/dev/null 2>&1 || need_pkgs="$need_pkgs curl"; \
    command -v tar >/dev/null 2>&1 || need_pkgs="$need_pkgs tar"; \
    command -v sha256sum >/dev/null 2>&1 || need_pkgs="$need_pkgs coreutils"; \
    command -v bash >/dev/null 2>&1 || need_pkgs="$need_pkgs bash"; \
    if [ -n "$need_pkgs" ] || [ "$need_node" = 1 ]; then \
      if ! command -v apt-get >/dev/null 2>&1; then \
        echo "metabench: cursor harness needs node${need_pkgs}; install them in a non-apt benchmark base image" >&2; \
        exit 1; \
      fi; \
      apt-get update; \
      apt-get install -y --no-install-recommends ca-certificates $need_pkgs; \
      if [ "$need_node" = 1 ]; then \
        arch=$(uname -m); \
        case "$arch" in \
          x86_64|amd64) node_arch=x64; node_sha=dde10a3a9dc4b3a942ecd0aef322dd9ed3ad869eebe7988cfba8101efd6ea937 ;; \
          aarch64|arm64) node_arch=arm64; node_sha=b6f6681e3560e4d61ffbcd6686e25640624276f4b6b28015647bbeee0fb9a5a8 ;; \
          *) echo "metabench: unsupported architecture for Node.js: $arch" >&2; exit 1 ;; \
        esac; \
        node_ver=24.24.0; \
        node_tar="node-v${node_ver}-linux-${node_arch}.tar.gz"; \
        curl -fsSL -o "/tmp/${node_tar}" "https://nodejs.org/dist/v${node_ver}/${node_tar}"; \
        echo "${node_sha}  /tmp/${node_tar}" | sha256sum -c -; \
        tar -xzf "/tmp/${node_tar}" -C /usr/local --strip-components=1 --no-same-owner; \
        rm -f "/tmp/${node_tar}"; \
      fi; \
      rm -rf /var/lib/apt/lists/*; \
    fi; \
    arch=$(uname -m); \
    case "$arch" in \
      x86_64|amd64) plat=x64; cli_sha=a79726c6e644520e993970be4c45775a6889802b67abe461a677a53219ae28e8 ;; \
      aarch64|arm64) plat=arm64; cli_sha=785c5f6bf2a60eb1121e27ed8c14f5ee07ed1b5b6692324f2d9a997238245eb5 ;; \
      *) echo "metabench: unsupported architecture for cursor CLI: $arch" >&2; exit 1 ;; \
    esac; \
    case "$cli_sha" in \
      UNPINNED_SHA256_PLACEHOLDER_REPLACE_WITH_64_HEX_DIGEST) \
        echo "metabench: cursor agent CLI sha256 for ${CLI_VERSION} (${plat}) is an unpinned placeholder; refusing to download or run it" >&2; \
        exit 1 ;; \
    esac; \
    printf '%s' "$cli_sha" | grep -Eq '^[0-9a-f]{64}$' || { echo "metabench: cursor agent CLI sha256 is not 64 hex" >&2; exit 1; }; \
    cli_tar=$(mktemp); \
    curl -fsSL -o "$cli_tar" "https://downloads.cursor.com/lab/${CLI_VERSION}/linux/${plat}/agent-cli-package.tar.gz"; \
    echo "$cli_sha  $cli_tar" | sha256sum -c -; \
    mkdir -p /opt/cursor-agent; \
    tar --strip-components=1 --no-same-owner -xzf "$cli_tar" -C /opt/cursor-agent; \
    rm -f "$cli_tar"; \
    chmod -R a+rX /opt/cursor-agent; \
    ln -sf /opt/cursor-agent/cursor-agent /usr/local/bin/cursor-agent; \
    ln -sf /opt/cursor-agent/cursor-agent /usr/local/bin/agent; \
    cursor-agent --version

COPY run.mjs /usr/local/bin/metabench-cursor
RUN chmod 0755 /usr/local/bin/metabench-cursor
