# syntax=docker/dockerfile:1
ARG BASE_IMAGE
FROM ${BASE_IMAGE}

ARG CLI_VERSION=0.2.0-rc.2

# dsh imports Node's Zstandard API even with plaintext session journals.
# Node 22.15+ supplies that API; older apt-based images are upgraded to Node 24.
RUN set -eux; \
    need_pkgs=""; \
    command -v bash >/dev/null 2>&1 || need_pkgs="$need_pkgs bash"; \
    command -v curl >/dev/null 2>&1 || need_pkgs="$need_pkgs curl"; \
    if [ -n "$need_pkgs" ]; then \
      command -v apt-get >/dev/null 2>&1 || { \
        echo "metabench: deepseek harness needs${need_pkgs}; install them in a non-apt benchmark base image" >&2; \
        exit 1; \
      }; \
      apt-get update; \
      apt-get install -y --no-install-recommends ca-certificates $need_pkgs; \
      rm -rf /var/lib/apt/lists/*; \
    fi; \
    if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1 || ! node -e "const [major, minor] = process.versions.node.split('.').map(Number); if (major < 22 || (major === 22 && minor < 15)) process.exit(1)"; then \
      command -v apt-get >/dev/null 2>&1 || { \
        echo 'metabench: deepseek harness needs Node 22.15+ and npm; preinstall them in a non-apt benchmark base image' >&2; \
        exit 1; \
      }; \
      apt-get update; \
      apt-get install -y --no-install-recommends curl ca-certificates coreutils; \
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
      rm -rf /var/lib/apt/lists/*; \
    fi; \
    npm install -g "@deepseek-ai/dsh@${CLI_VERSION}"; \
    dsh --version

COPY run.mjs /usr/local/bin/metabench-deepseek
RUN chmod 0755 /usr/local/bin/metabench-deepseek
