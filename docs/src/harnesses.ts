import bundleFiles from "virtual:harness-bundle-files";

interface HarnessTag {
  label: string;
  kind?: "lang" | "host";
}

interface HarnessFile {
  path: string;
  content: string | null;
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

// The npm package whose CLI each harness type layers into the agent image.
// Antigravity, Grok and Muse Code install native binaries (not npm); see agentDockerfile.
const NPM_PKG: Record<string, string> = {
  codex: "@openai/codex",
  "claude-code": "@anthropic-ai/claude-code",
  kimicode: "@moonshot-ai/kimi-code",
  opencode: "@opencode/cli",
};

// Read a string field (dotted path, e.g. "version") straight out of the rendered
// harness.json bundle so the landing never drifts from the real profile.
function bundleField(key: string, path: string): string | null {
  const f = (bundleFiles[key] ?? []).find((x) => x.path.endsWith("harness.json"));
  if (!f?.content) return null;
  try {
    let v: unknown = JSON.parse(f.content);
    for (const seg of path.split(".")) {
      if (v == null || typeof v !== "object") return null;
      v = (v as Record<string, unknown>)[seg];
    }
    return typeof v === "string" ? v : null;
  } catch {
    return null;
  }
}

// The locked CLI version from the profile's `version` field.
function bundleCliVersion(key: string): string | null {
  return bundleField(key, "version");
}

// The omc plugin version, read from the semver tag its marketplace is pinned to
// (…oh-my-claudecode.git#v5.2.0) — no separate field to drift out of sync.
function bundleOmcVersion(key: string): string | null {
  const f = (bundleFiles[key] ?? []).find((x) => x.path.endsWith("harness.json"));
  if (!f?.content) return null;
  try {
    const j = JSON.parse(f.content) as { marketplaces?: unknown };
    const mkts = j.marketplaces;
    if (!Array.isArray(mkts)) return null;
    for (const m of mkts) {
      if (typeof m !== "string") continue;
      const ref = m.slice(m.indexOf("#") + 1);
      const semver = ref.match(/^v?(\d+\.\d+\.\d+)$/);
      if (m.includes("#") && semver) return semver[1];
    }
    return null;
  } catch {
    return null;
  }
}

// The harness's own layer of the composed agent image: just the CLI install.
// Metabench supplies everything else (the `FROM <benchmark image>` base, the
// workdir). CLI_VERSION is a reusable build arg, filled from harness.json's version.
function agentDockerfile(key: string): string {
  if (key === "grok") {
    return [
      "ARG CLI_VERSION",
      "RUN curl -fsSL -o /usr/local/bin/grok \"https://x.ai/cli/grok-${CLI_VERSION}-linux-$(uname -m | sed 's/x86_64/x86_64/;s/aarch64/aarch64/')\" \\",
      "  && chmod +x /usr/local/bin/grok",
    ].join("\n");
  }
  if (key === "musecode") {
    return [
      "ARG CLI_VERSION",
      "RUN plat=$(uname -m | sed 's/x86_64/x86/;s/arm64/aarch64/')_linux \\",
      "  && base=\"https://lookaside.facebook.com/lookaside/muse/download/?channel=muse&version=${CLI_VERSION}\" \\",
      "  && artifact=$(curl -fsSL \"$base&file=manifest.json\" \\",
      "    | node -e 'let s=\"\";process.stdin.on(\"data\",(d)=>s+=d).on(\"end\",()=>{const a=JSON.parse(s).artifacts[process.argv[1]];console.log(a.url+\" \"+a.checksum)})' \"$plat\") \\",
      "  && curl -fsSL -o /usr/local/bin/muse \"${artifact% *}\" \\",
      "  && echo \"${artifact##* }  /usr/local/bin/muse\" | sha256sum -c - \\",
      "  && chmod +x /usr/local/bin/muse",
    ].join("\n");
  }
  if (key === "antigravity") {
    return [
      "ARG CLI_VERSION",
      "# Metabench pins the 1.5.11 tarball URL and sha512 per platform; other versions",
      "# must match Google's update manifest, which is what this sketch reads.",
      "RUN plat=linux_$(uname -m | sed 's/x86_64/amd64/;s/aarch64/arm64/') \\",
      "  && artifact=$(curl -fsSL \"https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/${plat}.json\" \\",
      "    | node -e 'let s=\"\";process.stdin.on(\"data\",(d)=>s+=d).on(\"end\",()=>{const m=JSON.parse(s);if(m.version!==process.argv[1])process.exit(1);console.log(m.url+\" \"+m.sha512)})' \"$CLI_VERSION\") \\",
      "  && curl -fsSL -o /tmp/agy.tar.gz \"${artifact% *}\" \\",
      "  && echo \"${artifact##* }  /tmp/agy.tar.gz\" | sha512sum -c - \\",
      "  && tar -xzf /tmp/agy.tar.gz -C /tmp antigravity \\",
      "  && install -m 0755 /tmp/antigravity /usr/local/bin/agy",
    ].join("\n");
  }
  const pkg = NPM_PKG[key] ?? key;
  return [`ARG CLI_VERSION`, `RUN npm i -g ${pkg}@\${CLI_VERSION}`].join("\n");
}

// The rendered bundle files plus the composed agent Dockerfile, shown right next
// to harness.json so the install is visible as a file in the bundle.
function bundleWithDockerfile(key: string): HarnessFile[] {
  return [...(bundleFiles[key] ?? []), { path: "Dockerfile", content: agentDockerfile(key) }];
}

export const HARNESS_EXAMPLES: HarnessExample[] = [
  {
    key: "codex",
    name: "codex",
    desc:
      "Default OpenAI Codex harness with their best available model.",
    tags: [
      { label: "codex", kind: "lang" },
      { label: "GPT 6 ASTRA - ULTRA" },
      { label: `v${bundleCliVersion("codex") ?? "?"}` },
    ],
    slug: "built-in harness / codex",
    title: "Codex harness",
    chips: [["lang", "codex"], ["", "gpt-6-astra"], ["", "ultra effort"], ["", "CODEX_HOME"]],
    summary:
      "Use this built-in harness when you want the baseline Codex CLI behavior with a declared model and reasoning effort. Metabench creates an isolated CODEX_HOME, preferring standard auth.json (ChatGPT plan / file-backed login) and only falling back to OPENAI_API_KEY or CODEX_ACCESS_TOKEN via codex login when no file-backed login is present, and does not add bundled skills or plugins.",
    commands: "metabench run --harness codex --benchmark examples/sha256-node",
    bundleRoot: "harnesses/codex",
    files: bundleWithDockerfile("codex"),
    facts: [
      ["model", "gpt-6-astra"],
      ["effort", "ultra"],
      ["cli version", bundleCliVersion("codex") ?? "locked"],
      ["authentication", "~/.codex/auth.json, else OPENAI_API_KEY / CODEX_ACCESS_TOKEN"],
      ["CLI type", "Codex CLI"],
    ],
    source: "harnesses/codex · src/adapters/registry.ts · src/adapters/codex.ts",
  },
  {
    key: "grok",
    name: "grok",
    desc:
      "Default xAI Grok CLI harness with Grok 4.6 at high effort.",
    tags: [
      { label: "grok", kind: "lang" },
      { label: "GROK 4.6 - HIGH" },
      { label: `v${bundleCliVersion("grok") ?? "1.0.46"}` },
    ],
    slug: "built-in harness / grok",
    title: "Grok harness",
    chips: [["lang", "grok"], ["", "grok-4.6"], ["", "high effort"], ["", "GROK_HOME"]],
    summary:
      "Use this built-in harness for the xAI Grok coding CLI. Metabench downloads the pinned native Linux binary into the composed agent image, creates an isolated GROK_HOME, prefers standard ~/.grok/auth.json (subscription/OIDC login) and only falls back to XAI_API_KEY when no file-backed login is present, and runs headless with streaming-json output and always-approve tool permissions. The built-in profile pins grok-4.6 at high reasoning effort; token and USD usage come from the stream end event.",
    commands: "metabench run --harness grok --benchmark examples/sha256-node",
    bundleRoot: "harnesses/grok",
    files: bundleWithDockerfile("grok"),
    facts: [
      ["model", "grok-4.6"],
      ["effort", "high"],
      ["cli version", bundleCliVersion("grok") ?? "1.0.46"],
      ["authentication", "~/.grok/auth.json, else XAI_API_KEY"],
      ["allowed hosts", "api.x.ai, auth.x.ai, cli-chat-proxy.grok.com"],
      ["CLI type", "Grok CLI (native binary)"],
    ],
    source: "harnesses/grok · src/adapters/registry.ts · src/adapters/grok.ts",
  },
  {
    key: "cursor",
    name: "cursor",
    desc:
      "Cursor Agent CLI harness with Grok 4.7 at extra-high effort.",
    tags: [
      { label: "cursor", kind: "lang" },
      { label: "GROK 4.7 - XHIGH" },
      { label: `v${bundleCliVersion("cursor") ?? "?"}` },
    ],
    slug: "built-in harness / cursor",
    title: "Cursor harness",
    chips: [["lang", "cursor"], ["", "grok-4.7-xhigh"], ["", "CURSOR_API_KEY"]],
    summary:
      "Use this harness for the Cursor Agent CLI. It is a custom bundle: the Dockerfile installs a pinned cursor-agent package onto the benchmark image, and a wrapper runs it headless with --force, --trust, and the sandbox disabled. The default model is Grok 4.7 at extra-high effort (grok-4.7-xhigh); pass --model to select another id from `agent models`. Auth is CURSOR_API_KEY from the Cursor dashboard. Token counts come from the CLI's JSON usage object; Cursor does not report dollars, so cost stays unavailable.",
    commands: "metabench run --harness cursor --benchmark examples/sha256-node",
    bundleRoot: "harnesses/cursor",
    files: bundleFiles["cursor"] ?? [],
    facts: [
      ["model", "grok-4.7-xhigh"],
      ["cli version", bundleCliVersion("cursor") ?? "pinned"],
      ["authentication", "CURSOR_API_KEY"],
      ["allowed hosts", "*.cursor.sh, *.cursor.com, *.cursorapi.com"],
      ["CLI type", "Cursor Agent CLI"],
    ],
    source: "harnesses/cursor · src/adapters/custom.ts",
  },
  {
    key: "deepseek",
    name: "deepseek",
    desc:
      "DeepSeek's dsh harness with DeepSeek Flash V4.1 through OpenRouter at max effort.",
    tags: [
      { label: "deepseek", kind: "lang" },
      { label: "DEEPSEEK FLASH V4.1 - MAX" },
      { label: `v${bundleCliVersion("deepseek") ?? "?"}` },
    ],
    slug: "built-in harness / deepseek",
    title: "DeepSeek Harness",
    chips: [["lang", "dsh"], ["", "openrouter/deepseek/deepseek-v4.1-flash"], ["", "max effort"], ["", "OPENROUTER_API_KEY"]],
    summary:
      "Use this harness for DeepSeek's own dsh coding agent. The custom bundle installs a pinned @deepseek-ai/dsh developer preview and runs its headless JSON profile through a wrapper in the benchmark container. The default model is DeepSeek Flash V4.1 through OpenRouter at max reasoning effort; authenticate with OPENROUTER_API_KEY. --model selects another OpenRouter model and retains max effort. Each repeat uses an isolated DSH_HOME. The wrapper prints the final assistant text for the completion contract and records journal usage across parent and subagent model calls, including retries. The CLI does not report raw USD cost. Complete token capture enables comparable cost from the versioned DeepSeek off-peak reference prices, separately from the actual OpenRouter bill.",
    commands: "metabench run --harness deepseek --benchmark examples/sha256-node",
    bundleRoot: "harnesses/deepseek",
    files: bundleFiles["deepseek"] ?? [],
    facts: [
      ["model", "openrouter/deepseek/deepseek-v4.1-flash"],
      ["effort", "max"],
      ["cli version", bundleCliVersion("deepseek") ?? "pinned"],
      ["authentication", "OPENROUTER_API_KEY"],
      ["raw USD cost", "unavailable (CLI does not report it)"],
      ["allowed hosts", "openrouter.ai"],
      ["CLI type", "DeepSeek Harness (dsh developer preview)"],
    ],
    source: "harnesses/deepseek · src/adapters/custom.ts",
  },
  {
    key: "kimicode",
    name: "kimicode",
    desc:
      "Default Kimi Code harness with Kimi K3 at max effort.",
    tags: [
      { label: "kimi-code", kind: "lang" },
      { label: "KIMI K3 - MAX" },
      { label: `v${bundleCliVersion("kimicode") ?? "2.1.1"}` },
    ],
    slug: "built-in harness / kimicode",
    title: "Kimi Code harness",
    chips: [["lang", "kimi-code"], ["", "kimi-k3"], ["", "max effort"], ["", "KIMI_MODEL_*"]],
    summary:
      "Use this built-in harness for Kimi K3 through the pinned Kimi Code CLI v2.1.1 and an automation-permitted API or local deployment. Metabench creates an isolated KIMI_CODE_HOME, uses Kimi's explicit KIMI_MODEL_* channel at max effort with K3's 1M-token context, installs ripgrep, derives the network allowlist from the configured endpoint, and computes comparable cost from Kimi's published K3 API rates. An HTTP 520 or 524 resumes the same session until it succeeds or the agent deadline passes. Subscription OAuth is rejected because Kimi subscriptions prohibit non-interactive batch use.",
    commands: "metabench run --harness kimicode --benchmark examples/sha256-node",
    bundleRoot: "harnesses/kimicode",
    files: bundleWithDockerfile("kimicode"),
    facts: [
      ["model", "kimi-k3"],
      ["API base", "api.moonshot.cn/v1"],
      ["provider", "OpenAI-compatible"],
      ["effort", "max"],
      ["context", "1M tokens"],
      ["cli version", bundleCliVersion("kimicode") ?? "2.1.1"],
      ["authentication", "KIMI_MODEL_API_KEY (env-file)"],
      ["allowed hosts", "api.moonshot.cn (profile default)"],
      ["CLI type", "Kimi Code CLI"],
    ],
    source: "harnesses/kimicode · src/adapters/registry.ts · src/adapters/kimicode.ts",
  },
  {
    key: "musecode",
    name: "musecode",
    desc:
      "Default Meta Muse Code harness with Muse Wonder at high effort.",
    tags: [
      { label: "muse-code", kind: "lang" },
      { label: "MUSE WONDER 1.0 - HIGH" },
      { label: `v${bundleCliVersion("musecode") ?? "1.4.6-R6000.1"}` },
    ],
    slug: "built-in harness / musecode",
    title: "Muse Code harness",
    chips: [["lang", "muse-code"], ["", "muse-wonder-1.0"], ["", "high effort"], ["", "XDG homes"]],
    summary:
      "Use this built-in harness for Meta's Muse Code CLI. Metabench downloads the pinned native Linux binary from Meta's release manifest into the composed agent image and verifies its sha256, creates isolated XDG config and data homes, prefers a file-backed Muse auth.json and only falls back to META_API_KEY when none is present, and runs muse exec headless with JSON output and --yolo, which turns off approvals and Muse's own sandbox inside the container. The built-in profile pins muse-wonder-1.0 at high reasoning effort with --contributor-mode off to retain the requested checkpoint. The JSON stream carries no usage, so token counts come from available session logs of the main agent, its subagents, and Muse's reminder agents. The pinned CLI can omit skill-reminder logs: captured counts are retained, but those runs have usage_complete: false and are excluded from comparable token and cost statistics. Muse reports no USD, so with complete capture, comparable cost comes from Meta's published per-token rates. The subscription-only muse-wonder-full-1.0 needs the subscription-bound key a Linux muse login stores in ~/.config/muse/auth.json, supplied through METABENCH_MUSECODE_HOME or as META_API_KEY (a macOS login keeps its secret in the Keychain, so its auth.json is ignored), and its cost is an API-equivalent estimate at Muse Wonder's API rates.",
    commands:
      "metabench run --harness musecode --benchmark examples/sha256-node\n\n# Muse Wonder Full: subscription-bound key (METABENCH_MUSECODE_HOME or META_API_KEY)\nmetabench run --harness musecode --benchmark examples/sha256-node --model muse-wonder-full-1.0",
    bundleRoot: "harnesses/musecode",
    files: bundleWithDockerfile("musecode"),
    facts: [
      ["model", "muse-wonder-1.0"],
      ["effort", "high"],
      ["cli version", bundleCliVersion("musecode") ?? "1.4.6-R6000.1"],
      ["authentication", "~/.config/muse/auth.json or METABENCH_MUSECODE_HOME, else META_API_KEY"],
      ["raw USD cost", "unavailable (CLI does not report it)"],
      ["allowed hosts", "api.meta.ai, auth.meta.com"],
      ["CLI type", "Muse Code CLI (native binary)"],
    ],
    source: "harnesses/musecode · src/adapters/registry.ts · src/adapters/musecode.ts",
  },
  {
    key: "antigravity",
    name: "antigravity",
    desc:
      "Default Google Antigravity CLI harness with Gemini 4 Argon at high effort.",
    tags: [
      { label: "antigravity", kind: "lang" },
      { label: "GEMINI 4 ARGON - HIGH" },
      { label: `v${bundleCliVersion("antigravity") ?? "1.5.11"}` },
    ],
    slug: "built-in harness / antigravity",
    title: "Antigravity harness",
    chips: [["lang", "antigravity"], ["", "gemini-4-argon"], ["", "high effort"], ["", "OAuth token file"]],
    summary:
      "Use this built-in harness for Google's Antigravity CLI (agy). Metabench installs the pinned native Linux binary into the composed agent image after checking its sha512, sets HOME to a disposable home holding only the CLI's OAuth token file, and runs agy -p headless with stream-json output and --dangerously-skip-permissions inside the container. The built-in profile pins gemini-4-argon at high effort (Argon accepts low, medium and high). The token comes from METABENCH_ANTIGRAVITY_OAUTH_TOKEN (the file's JSON, which is how cloud workers that receive only the env file authenticate) or from ~/.gemini/antigravity-cli/antigravity-oauth-token, and is never forwarded as env. Token counts come from the stream's result usage; a run cut short sums its finished steps and has usage_complete: false. agy reports no USD, so with complete capture, comparable cost is an API-equivalent estimate at Google's Gemini 4 Argon API rate.",
    commands:
      "metabench run --harness antigravity --benchmark examples/sha256-node\n\n# Cloud workers receive only the env file: put the token file's JSON there\n# METABENCH_ANTIGRAVITY_OAUTH_TOKEN='{\"token\":{...}}'",
    bundleRoot: "harnesses/antigravity",
    files: bundleWithDockerfile("antigravity"),
    facts: [
      ["model", "gemini-4-argon"],
      ["effort", "high"],
      ["cli version", bundleCliVersion("antigravity") ?? "1.5.11"],
      ["authentication", "METABENCH_ANTIGRAVITY_OAUTH_TOKEN, else ~/.gemini/antigravity-cli/antigravity-oauth-token or METABENCH_ANTIGRAVITY_HOME"],
      ["raw USD cost", "unavailable (CLI does not report it)"],
      ["allowed hosts", "daily-cloudcode-pa.googleapis.com, oauth2.googleapis.com, www.googleapis.com, lh3.googleusercontent.com"],
      ["CLI type", "Antigravity CLI (native binary)"],
    ],
    source: "harnesses/antigravity · src/adapters/registry.ts · src/adapters/antigravity.ts",
  },
  {
    key: "claude-code",
    name: "claude-code",
    desc:
      "Default Anthropic Claude Code harness with their best available model.",
    tags: [
      { label: "claude-code", kind: "lang" },
      { label: "CLAUDE FABLE 5.1 - MAX" },
      { label: `v${bundleCliVersion("claude-code") ?? "?"}` },
    ],
    slug: "built-in harness / claude-code",
    title: "Claude Code harness",
    chips: [["lang", "claude-code"], ["", "claude-fable-5-1"], ["", "max effort"], ["", "CLAUDE_CONFIG_DIR"]],
    summary:
      "Use this built-in harness when you want the baseline Claude Code behavior with a declared model and max effort. In Docker runs, Metabench prepares an isolated Claude config directory, preferring explicit auth and otherwise copying only a standard file-backed credential, and does not add bundled plugins, skills, or settings.",
    commands: "metabench run --harness claude-code --benchmark examples/sha256-node",
    bundleRoot: "harnesses/claude-code",
    files: bundleWithDockerfile("claude-code"),
    facts: [
      ["model", "claude-fable-5-1"],
      ["effort", "max"],
      ["cli version", bundleCliVersion("claude-code") ?? "locked"],
      ["CLI type", "Claude Code CLI"],
    ],
    source: "harnesses/claude-code · src/adapters/registry.ts · src/adapters/claude-code.ts",
  },
  {
    key: "claude-code-omc",
    name: "claude-code-omc",
    desc:
      "Claude Code plus the oh-my-claude-code plugin suite — its skills, agents, and commands, pinned.",
    tags: [
      { label: "claude-code", kind: "lang" },
      { label: "CLAUDE FABLE 5.1 - MAX" },
      { label: `v${bundleCliVersion("claude-code-omc") ?? "?"}` },
      { label: `omc v${bundleOmcVersion("claude-code-omc") ?? "?"}` },
    ],
    slug: "built-in harness / claude-code-omc",
    title: "Claude Code + oh-my-claude-code",
    chips: [
      ["lang", "claude-code"],
      ["", "claude-fable-5-1"],
      ["", "max effort"],
      ["", "oh-my-claude-code"],
      ["", "CLAUDE_CONFIG_DIR"],
    ],
    summary:
      `The same claude-code harness (Fable 5.1, max effort) with the oh-my-claude-code plugin installed into the isolated CLAUDE_CONFIG_DIR — bringing all its skills, agents, and commands. The omc marketplace is pinned to the v${bundleOmcVersion("claude-code-omc") ?? "?"} tag for reproducible installs. It needs no Dockerfile of its own: the default claude-code image layer (npm i -g @anthropic-ai/claude-code) sets it up exactly as for claude-code, and omc loads from the mounted config dir at run time.`,
    commands: "metabench run --harness claude-code-omc --benchmark examples/sha256-node",
    bundleRoot: "harnesses/claude-code-omc",
    files: bundleFiles["claude-code-omc"] ?? [],
    facts: [
      ["model", "claude-fable-5-1"],
      ["effort", "max"],
      ["cli version", bundleCliVersion("claude-code-omc") ?? "locked"],
      ["omc version", bundleOmcVersion("claude-code-omc") ?? "?"],
      ["plugins", `oh-my-claude-code (pinned @ v${bundleOmcVersion("claude-code-omc") ?? "?"} tag)`],
      ["agent image", "default claude-code layer (no Dockerfile)"],
      ["CLI type", "Claude Code CLI"],
    ],
    source: "harnesses/claude-code-omc · src/adapters/registry.ts · src/adapters/claude-code.ts",
  },
  {
    key: "opencode",
    name: "opencode",
    desc:
      "Default sst/opencode harness with Kimi K3 through OpenRouter.",
    tags: [
      { label: "opencode", kind: "lang" },
      { label: "KIMI K3 - OPENROUTER" },
      { label: `v${bundleCliVersion("opencode") ?? "?"}` },
    ],
    slug: "built-in harness / opencode",
    title: "opencode harness",
    chips: [["lang", "opencode"], ["", "openrouter/moonshotai/kimi-k3"], ["", "OPENROUTER_API_KEY"], ["", "XDG homes"]],
    summary:
      "Use this built-in harness when you want the baseline opencode CLI behavior. Headless runs use opencode run --standalone --auto; the working directory is already the workspace, so the removed v2 --dir flag is not passed. The shipped profile pins openrouter/moonshotai/kimi-k3 through OpenRouter (OPENROUTER_API_KEY). It also configures openrouter/deepseek/deepseek-v4.1-flash at max reasoning effort; select it with --model to benchmark DeepSeek Flash V4.1 through OpenCode. The egress allowlist admits only OpenRouter, the OpenCode 2 catalog at models.opencode.ai, models.dev, and the npm registry — to use another provider under the default model-apis network, create a profile whose allowHosts include that provider. --model (provider/model form) or METABENCH_OPENCODE_MODEL overrides the model. Metabench creates isolated XDG config/data homes, preferring explicit provider environment keys and otherwise copying only the standard opencode auth.json, and does not add bundled skills or plugins.",
    commands:
      "metabench run --harness opencode --benchmark examples/sha256-node --model openrouter/moonshotai/kimi-k3\n\n# DeepSeek Flash V4.1 at max reasoning effort\nmetabench run --harness opencode --benchmark examples/sha256-node --model openrouter/deepseek/deepseek-v4.1-flash",
    bundleRoot: "harnesses/opencode",
    files: bundleWithDockerfile("opencode"),
    facts: [
      ["model", "openrouter/moonshotai/kimi-k3"],
      ["DeepSeek model", "openrouter/deepseek/deepseek-v4.1-flash (max effort)"],
      ["cli version", bundleCliVersion("opencode") ?? "locked"],
      ["authentication", "OPENROUTER_API_KEY, else opencode auth.json"],
      ["allowed hosts", "openrouter.ai, models.opencode.ai, models.dev, registry.npmjs.org"],
      ["CLI type", "opencode CLI"],
    ],
    source: "harnesses/opencode · src/adapters/registry.ts · src/adapters/opencode.ts",
  },
];
