// Official Node.js binary tarball, pinned from nodejs.org/dist SHASUMS256.txt.
// Replaces the NodeSource setup script (`curl | bash`) in image and VM bootstrap.
export const NODE_DIST_VERSION = "24.24.0";

export const NODE_DIST_SHA256 = {
  x64: "dde10a3a9dc4b3a942ecd0aef322dd9ed3ad869eebe7988cfba8101efd6ea937",
  arm64: "b6f6681e3560e4d61ffbcd6686e25640624276f4b6b28015647bbeee0fb9a5a8",
} as const;

// Shell commands that download the tarball, check sha256, then extract it.
// sha256sum runs before tar, so a mismatched file is never unpacked or executed.
// The archive is owned by uid 1001; root's tar keeps archive owners by default,
// which would hand /usr/local/{bin,lib} to whatever user has that uid.
export function nodeDistInstallCommandLines(): string[] {
  return [
    "arch=$(uname -m)",
    'case "$arch" in',
    `  x86_64|amd64) node_arch=x64; node_sha=${NODE_DIST_SHA256.x64} ;;`,
    `  aarch64|arm64) node_arch=arm64; node_sha=${NODE_DIST_SHA256.arm64} ;;`,
    '  *) echo "metabench: unsupported architecture for Node.js: $arch" >&2; exit 1 ;;',
    "esac",
    `node_ver=${NODE_DIST_VERSION}`,
    'node_tar="node-v${node_ver}-linux-${node_arch}.tar.gz"',
    'curl -fsSL -o "/tmp/${node_tar}" "https://nodejs.org/dist/v${node_ver}/${node_tar}"',
    'echo "${node_sha}  /tmp/${node_tar}" | sha256sum -c -',
    'tar -xzf "/tmp/${node_tar}" -C /usr/local --strip-components=1 --no-same-owner',
    'rm -f "/tmp/${node_tar}"',
  ];
}

export function nodeDistInstallScript(): string {
  return ["set -eux", ...nodeDistInstallCommandLines()].join("\n");
}

// One physical line of a Dockerfile RUN continued with `\`. A trailing `\`
// deletes the newline, so ordinary commands need `;`. `case`/`esac` do not.
export function nodeDistInstallDockerfileLines(indent: string): string[] {
  return nodeDistInstallCommandLines().map((line) => {
    const needsSemi = !line.endsWith(" in") && !line.endsWith(";;");
    const body = needsSemi ? `${line};` : line;
    return `${indent}${body} \\`;
  });
}
