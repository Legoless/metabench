import bundleFiles from "virtual:harness-bundle-files";

interface HarnessTag {
  label: string;
  kind?: "lang" | "host";
}

interface HarnessFile {
  path: string;
  content: string | null;
  held?: boolean;
  mediaType?: string;
  previewUrl?: string;
}

export interface HarnessExample {
  key: string;
  name: string;
  desc: string;
  tags: HarnessTag[];
  slug: string;
  title: string;
  chips: [string, string][];
  summary: string;
  commands: string;
  bundleRoot: string;
  files: HarnessFile[];
  facts: [string, string][];
  source: string;
}

export const HARNESS_EXAMPLES: HarnessExample[] = [
  {
    key: "codex",
    name: "codex",
    desc:
      "The stock Codex CLI harness: harness.json pins GPT 5.5/xhigh effort, with no bundled CODEX_HOME, skills, or custom AGENTS.md.",
    tags: [{ label: "codex", kind: "lang" }, { label: "GPT 5.5 - XHIGH" }],
    slug: "built-in harness / codex",
    title: "Stock Codex harness",
    chips: [["lang", "codex"], ["", "gpt-5.5"], ["", "xhigh effort"], ["", "CODEX_HOME"]],
    summary:
      "Use this built-in harness when you want the baseline Codex CLI behavior with a declared model and reasoning effort. Metabench creates an isolated CODEX_HOME for the run, seeds auth from explicit environment credentials, and does not add bundled skills, plugins, or instruction files.",
    commands:
      "# built in from ./harnesses/codex\nmetabench harness --show codex\nmetabench run --harness codex --benchmark examples/sha256-node",
    bundleRoot: "harnesses/codex",
    files: bundleFiles["codex"] ?? [],
    facts: [
      ["model", "gpt-5.5"],
      ["effort", "xhigh"],
      ["CLI type", "Codex CLI"],
    ],
    source: "harnesses/codex · src/adapters/registry.ts · src/adapters/codex.ts",
  },
  {
    key: "claude-code",
    name: "claude-code",
    desc:
      "The stock Claude Code harness: harness.json pins Claude Opus 4.8/max effort, with no bundled CLAUDE_CONFIG_DIR, plugins, or custom CLAUDE.md.",
    tags: [{ label: "claude-code", kind: "lang" }, { label: "CLAUDE OPUS 4.8 - MAX" }],
    slug: "built-in harness / claude-code",
    title: "Stock Claude Code harness",
    chips: [["lang", "claude-code"], ["", "claude-opus-4-8"], ["", "max effort"], ["", "CLAUDE_CONFIG_DIR"]],
    summary:
      "Use this built-in harness when you want the baseline Claude Code behavior with a declared model and max effort. In Docker runs, Metabench prepares an isolated Claude config directory from explicit auth and does not add bundled plugins, skills, settings, or instruction files.",
    commands:
      "# built in from ./harnesses/claude-code\nmetabench harness --show claude-code\nmetabench run --harness claude-code --benchmark examples/sha256-node",
    bundleRoot: "harnesses/claude-code",
    files: bundleFiles["claude-code"] ?? [],
    facts: [
      ["model", "claude-opus-4-8"],
      ["effort", "max"],
      ["CLI type", "Claude Code CLI"],
    ],
    source: "harnesses/claude-code · src/adapters/registry.ts · src/adapters/claude-code.ts",
  },
];
