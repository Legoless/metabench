/// <reference types="vite/client" />

declare module "virtual:benchmark-files" {
  // suite/task → the files in that benchmark folder. `content` is the file text
  // for setup/harness files; image files may carry a preview URL.
  const files: Record<
    string,
    { path: string; content: string | null; held?: boolean; mediaType?: string; previewUrl?: string }[]
  >;
  export default files;
}

declare module "virtual:harness-bundle-files" {
  // harness name → sample bundle files under docs/examples/harnesses/<name>/.
  const files: Record<
    string,
    { path: string; content: string | null; held?: boolean; mediaType?: string; previewUrl?: string }[]
  >;
  export default files;
}
