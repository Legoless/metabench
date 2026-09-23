// Basenames skipped when provisioning a workspace, diffing it, and
// fingerprinting benchmark/workspace content. Covers VCS metadata plus common
// build-artifact / dependency directories across ecosystems, so a benchmark's
// toolchain output (Rust `target/`, Python `__pycache__`, Ruby `.bundle`, …)
// never pollutes `workspace-diff.json` or content fingerprints.
// Matched by path segment (basename), not by full path.
export const DEFAULT_WORKSPACE_IGNORE: readonly string[] = [
  // VCS
  ".git",
  // macOS Finder metadata (would make content_sha differ from a clean clone)
  ".DS_Store",
  // JS / TS
  "node_modules",
  // Swift
  ".build",
  ".swiftpm",
  // Rust
  "target",
  // Python
  "__pycache__",
  ".venv",
  "venv",
  ".pytest_cache",
  ".mypy_cache",
  // Ruby (bundler)
  ".bundle",
];

const IGNORE_SET = new Set<string>(DEFAULT_WORKSPACE_IGNORE);

/** True if a path segment (file or directory basename) should be skipped. */
export function shouldIgnore(basename: string): boolean {
  return IGNORE_SET.has(basename);
}
