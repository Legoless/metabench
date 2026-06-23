/// <reference types="vite/client" />

declare module "virtual:benchmark-files" {
  // suite/task → the files in that benchmark folder. `content` is the file text
  // for setup/harness files; null for binaries and for the held-back reference.
  const files: Record<string, { path: string; content: string | null; held?: boolean }[]>;
  export default files;
}

declare module "virtual:harness-bundle-files" {
  // harness name → sample bundle files under docs/examples/harnesses/<name>/.
  const files: Record<string, { path: string; content: string | null; held?: boolean }[]>;
  export default files;
}
