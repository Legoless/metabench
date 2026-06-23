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
    key: "omx-codex",
    name: "omx-codex",
    desc:
      "A Codex harness profile as a real bundle: harness.json plus a .claude resource pack with config and AGENTS.md instructions.",
    tags: [{ label: "codex", kind: "lang" }, { label: "GPT 5.5 - HIGH" }],
    slug: "harness bundle / omx-codex",
    title: "OMX Codex bundle with portable config files",
    chips: [["lang", "codex"], ["", "CODEX_HOME"], ["", "global instructions"]],
    summary:
      "Use this shape when a Codex benchmark run needs a named, repeatable profile. The bundle is the unit of configuration: harness.json declares the adapter and points its resources field at the included .claude directory and instruction files that Metabench injects into the harness prompt.",
    commands:
      "# sample bundle root\n~/.metabench/harnesses/omx-codex/\n\n# once the bundle exists under METABENCH_HOME, run it by name\n./bin/metabench.js harness --show omx-codex\n./bin/metabench.js run --harness omx-codex --benchmark examples/sha256-node",
    bundleRoot: "docs/examples/harnesses/omx-codex",
    files: bundleFiles["omx-codex"] ?? [],
    facts: [
      ["profile root", "~/.metabench/harnesses/omx-codex"],
      ["manifest", "harness.json declares type, model, resources, and Codex config"],
      ["resources", ".claude contains config.toml and AGENTS.md"],
      ["runtime config", "resources.homeDir points to .claude for the temporary CODEX_HOME"],
      ["instructions", "resources.instructions loads .claude/AGENTS.md"],
    ],
    source: "docs/examples/harnesses/omx-codex · src/adapters/user-harness.ts",
  },
  {
    key: "omc-claude-code",
    name: "omc-claude-code",
    desc:
      "A Claude Code harness profile as a bundle: harness.json plus a .claude resource pack with settings and custom CLAUDE.md.",
    tags: [{ label: "claude-code", kind: "lang" }, { label: "CLAUDE OPUS 4.8 - DEFAULT" }],
    slug: "harness bundle / omc-claude-code",
    title: "OMC Claude Code bundle with local instructions",
    chips: [["lang", "claude-code"], ["", "CLAUDE_CONFIG_DIR"], ["", "local instructions"]],
    summary:
      "Use this shape when Claude Code should run with a controlled profile instead of whichever local ~/.claude happens to be active. The stored bundle carries the harness manifest and points its resources field at a .claude directory containing runtime settings and custom CLAUDE.md.",
    commands:
      "# sample bundle root\n~/.metabench/harnesses/omc-claude-code/\n\n# once the bundle exists under METABENCH_HOME, run it by name\n./bin/metabench.js harness --show omc-claude-code\n./bin/metabench.js run --harness omc-claude-code --benchmark mining/randomx",
    bundleRoot: "docs/examples/harnesses/omc-claude-code",
    files: bundleFiles["omc-claude-code"] ?? [],
    facts: [
      ["profile root", "~/.metabench/harnesses/omc-claude-code"],
      ["manifest", "harness.json declares type, model, resources, and Claude options"],
      ["resources", ".claude contains settings.json and CLAUDE.md"],
      ["runtime config", "resources.homeDir points to .claude for the temporary CLAUDE_CONFIG_DIR"],
      ["instructions", "resources.instructions loads .claude/CLAUDE.md"],
    ],
    source: "docs/examples/harnesses/omc-claude-code · src/adapters/user-harness.ts",
  },
];
