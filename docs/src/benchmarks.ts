// ─────────────────────────────────────────────────────────────────────────
// Benchmark registry — sourced LIVE from the real files under ../benchmarks.
// benchmark.json / Dockerfile / judge fixtures are imported into the
// module graph and the file tree + contents come from the `virtual:benchmark-
// files` plugin (see vite.config.ts), so the modal always reflects the
// committed files and `vite dev` hot-reloads on change. The facts grid is
// *derived* from the manifest + Dockerfile, not hand-copied.
// ─────────────────────────────────────────────────────────────────────────

import benchFiles from "virtual:benchmark-files";

import randomxManifest from "../../benchmarks/mining/randomx/benchmark.json";
import randomxDockerfile from "../../benchmarks/mining/randomx/Dockerfile?raw";
import miningFixtures from "../../benchmarks/mining/randomx/judge/fixtures.json";

import sha256Manifest from "../../benchmarks/examples/sha256-node/benchmark.json";
import sha256NodeDockerfile from "../../benchmarks/examples/sha256-node/Dockerfile?raw";
import sha256RubyDockerfile from "../../benchmarks/examples/sha256-ruby/Dockerfile?raw";
import sha256PythonDockerfile from "../../benchmarks/examples/sha256-python/Dockerfile?raw";

import cnManifest from "../../benchmarks/coingen/cn1/benchmark.json";
import cnDockerfile from "../../benchmarks/coingen/cn1/Dockerfile?raw";

import helloManifest from "../../benchmarks/diagnostics/hello/benchmark.json";

import kingdomSlashersManifest from "../../benchmarks/kingdomslashers/pathways/benchmark.json";
import kingdomSlashersDockerfile from "../../benchmarks/kingdomslashers/pathways/Dockerfile?raw";

import deepsweAnkoManifest from "../../benchmarks/deepswe/anko-default-function-arguments/benchmark.json";
import deepsweAnkoDockerfile from "../../benchmarks/deepswe/anko-default-function-arguments/Dockerfile?raw";

import terminalBenchAstropyManifest from "../../benchmarks/terminal-bench/swe-bench-astropy-separability/benchmark.json";
import terminalBenchAstropyDockerfile from "../../benchmarks/terminal-bench/swe-bench-astropy-separability/Dockerfile?raw";

// ── types ────────────────────────────────────────────────────────────────
interface Instruction {
  id: string;
  language?: string;
  expectedOutputs?: string[];
  workspace_repo?: { source?: string; ref?: string; history?: "strip" | "squash" | "keep" };
  respond_command?: string;
  judge_command?: string;
  runCommand?: string;
  reference?: unknown;
}
interface Manifest {
  suite: string;
  task: string;
  title: string;
  budgets?: { wall_clock_seconds?: number; tokens_in?: number; tokens_out?: number; cost_usd?: number };
  network?: { mode?: "open" | "model-apis" | "none"; sandbox?: boolean };
  instructions?: Instruction[];
  docker?: { enabled?: boolean; target?: string; reference_target?: string; run_args?: string[] };
}
interface Fixtures {
  groups: { name: string; key_hex: string; vectors: { name: string; input_hex: string; expected_hex: string }[] }[];
}

export interface BenchFile {
  path: string;
  content: string | null;
  held?: boolean;
  mediaType?: string;
  previewUrl?: string;
}
export interface Vector {
  key: string;
  input: string;
  hash: string;
}
export interface Tag {
  label: string;
  kind?: "lang" | "host";
}
export interface BenchCard {
  key: string;
  name: string;
  featured?: boolean;
  desc: string;
  tags: Tag[];
}
export interface BenchDetail {
  slug: string;
  title: string;
  chips: [string, string][];
  summary: string;
  run: string;
  facts: [string, string][];
  vectors?: Vector[];
  filesKey: string;
  files: BenchFile[];
  source: string;
  outputExample?: OutputExample;
}

export interface OutputExampleRow {
  harness: string;
  model?: string;
  completion: number;
  score?: number | null;
  costUsd?: number;
  wallClockSeconds?: number;
  tokensIn?: number;
  tokensOut?: number;
}

export interface OutputExample {
  rows: OutputExampleRow[];
  testResult: {
    passed: number;
    failed: number;
    total: number;
    completion: number;
    score?: number;
    scoreLabel?: string;
    failures: string[];
  };
  note: string;
}

const M = (x: unknown) => x as Manifest;
const filesFor = (key: string): BenchFile[] => benchFiles[key] ?? [];

// ── derive facts straight from the manifest + Dockerfile ───────────────────
function deriveDockerfile(df?: string) {
  if (!df) return {} as { image?: string; refTag?: string };
  const image = df.match(/^FROM\s+(\S+)/m)?.[1];
  const refTag = df.match(/RANDOMX_TAG=(\S+)/)?.[1];
  return { image, refTag };
}

function factsFromManifest(manifest: unknown, df?: string): [string, string][] {
  const m = M(manifest);
  const t = m.instructions?.[0];
  const { image, refTag } = deriveDockerfile(df);
  const facts: [string, string][] = [];
  if (t?.language) facts.push(["language", t.language]);
  if (image) facts.push(["image", image]);
  if (t?.expectedOutputs?.length) facts.push(["agent produces", t.expectedOutputs.join(" · ")]);
  if (t?.workspace_repo?.source) {
    const repo = t.workspace_repo;
    const source = repo.source!.replace(/^https:\/\/github\.com\//, "github:");
    const ref = repo.ref ? `@${repo.ref.slice(0, 12)}` : "@default HEAD";
    facts.push(["workspace repo", `${source}${ref} · history=${repo.history ?? "strip"}`]);
  }
  if (t) {
    const flow = [
      t.respond_command && "respond",
      t.judge_command && "judge",
      t.runCommand && (t.runCommand.startsWith("judge/run.sh") ? "judge/run.sh" : "run"),
    ]
      .filter(Boolean)
      .join(" → ");
    facts.push(["instruction", `${t.id}${flow ? " — " + flow : ""}`]);
  }
  if (m.budgets) {
    const b = m.budgets;
    const parts: string[] = [];
    if (b.wall_clock_seconds) parts.push(`≤ ${b.wall_clock_seconds} s`);
    if (b.tokens_in) parts.push(`${Math.round(b.tokens_in / 1000)}k in`);
    if (b.tokens_out) parts.push(`${Math.round(b.tokens_out / 1000)}k out`);
    if (b.cost_usd) parts.push(`≤ $${b.cost_usd}`);
    if (parts.length) facts.push(["budgets", parts.join(" · ")]);
  }
  if (m.docker?.enabled) {
    const d = m.docker;
    const parts: string[] = [];
    if (d.target) parts.push(`target=${d.target}`);
    if (d.reference_target) parts.push(`reference_target=${d.reference_target}`);
    if (d.run_args?.length) parts.push(d.run_args.join(" "));
    facts.push(["container", parts.join(" · ") || "docker"]);
  } else {
    facts.push(["container", "host-only (--no-docker)"]);
  }
  if (t?.respond_command && t?.judge_command) {
    facts.push(["isolation", "respond → judge"]);
  }
  if (m.network?.sandbox || m.network?.mode) {
    const mode = m.network.mode ?? "open";
    facts.push(["agent sandbox", `${m.network.sandbox ? "filesystem sandbox" : "host filesystem"} · network=${mode}`]);
  }
  if (refTag) facts.push(["upstream", `tevador/RandomX ${refTag} C++`]);
  return facts;
}

// ── decode parity fixtures → readable vectors ──────────────────────────────
function hexToText(hex: string): string {
  const bytes = new Uint8Array((hex.match(/.{1,2}/g) || []).map((h) => parseInt(h, 16)));
  try {
    const s = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (/^[\x20-\x7e]*$/.test(s)) return s;
  } catch {
    /* not printable UTF-8 → fall through */
  }
  return `0x${hex.slice(0, 16)}… (${bytes.length} B binary)`;
}
function randomxVectors(): Vector[] {
  const out: Vector[] = [];
  for (const g of (miningFixtures as unknown as Fixtures).groups) {
    for (const v of g.vectors) out.push({ key: g.name, input: hexToText(v.input_hex), hash: v.expected_hex });
  }
  return out;
}

const exampleImages = [sha256NodeDockerfile, sha256RubyDockerfile, sha256PythonDockerfile]
  .map((df) => deriveDockerfile(df).image)
  .filter(Boolean)
  .join(" · ");

// ── the registry: cards (presentation) + details (live data) ───────────────
export const BENCH_CARDS: BenchCard[] = [
  {
    key: "mining/randomx",
    name: "mining/randomx",
    featured: true,
    desc: "RandomX — Monero's CPU proof-of-work. The agent implements the full VM (256 MiB Argon2d cache, AES generators, eight 256-instruction programs, IEEE-754 float ops) and is checked byte-for-byte against canonical fixtures.",
    tags: [{ label: "swift", kind: "lang" }, { label: "parity vs canonical fixtures · tevador C++" }],
  },
  {
    key: "examples",
    name: "examples/sha256-node · -ruby · -python",
    desc: "A minimal iterated-SHA-256 kernel, one task per pinned image — the copy-paste templates for bringing a new language toolchain via Docker.",
    tags: [
      { label: "node", kind: "lang" },
      { label: "ruby", kind: "lang" },
      { label: "python", kind: "lang" },
    ],
  },
  {
    key: "coingen",
    name: "coingen/cn0 · coingen/cn1",
    desc: "CryptoNight v0 / v1 mining hashes in Swift — now containerized and isolated like the rest. The agent builds offline and is checked byte-for-byte against canonical Monero CryptoNight fixtures (cn/0 + cn/1).",
    tags: [{ label: "swift", kind: "lang" }, { label: "parity vs Monero cn/0 · cn/1" }],
  },
  {
    key: "kingdomslashers/pathways",
    name: "kingdomslashers/pathways",
    desc: "Trace enemy path centerlines from five KingdomSlashers map backgrounds. The judge scores each generated polyline against human-approved routes by geometric closeness and path count.",
    tags: [{ label: "json", kind: "lang" }, { label: "vision · path geometry" }],
  },
  {
    key: "deepswe/anko-default-function-arguments",
    name: "deepswe/anko-default-function-arguments",
    desc: "A DeepSWE-derived Anko task: clone a pinned upstream Go repo, strip git history, then add default function-argument support without regenerating parser artifacts.",
    tags: [{ label: "go", kind: "lang" }, { label: "git workspace · DeepSWE" }],
  },
  {
    key: "terminal-bench/swe-bench-astropy-separability",
    name: "terminal-bench/swe-bench-astropy-separability",
    desc: "A Terminal-Bench-derived Astropy debugging task: clone the pinned Astropy repo, strip git history, and fix nested CompoundModel separability.",
    tags: [{ label: "python", kind: "lang" }, { label: "git workspace · Terminal-Bench" }],
  },
  {
    key: "diagnostics/hello",
    name: "diagnostics/hello",
    desc: "The trivial host-path smoke test — write a file, verify it. Proves the pipeline end-to-end without Docker.",
    tags: [{ label: "host-only", kind: "host" }],
  },
];

export const BENCH_DETAIL: Record<string, BenchDetail> = {
  "mining/randomx": {
    slug: "mining / randomx · sample",
    title: M(randomxManifest).title,
    chips: [["lang", "swift"], ["", "docker · isolated"], ["", "sample"]],
    summary:
      "RandomX is Monero's CPU proof-of-work, live since network upgrade v12 (Nov 2019). The agent implements the full VM in pure Swift — a 256 MiB Argon2d-derived cache, AES round generators, eight 256-instruction programs run 2048× each, and IEEE-754 float ops — then is checked byte-for-byte against canonical fixtures. Floating-point divergence anywhere in the VM produces a wrong digest, so completion drops instead of receiving partial credit.",
    run: "# 1 · build Metabench once\nnpm install\nnpm run build\n\n# 2 · score a real agent\n./bin/metabench run --harness claude-code --benchmark mining/randomx \\\n  --model claude-opus-4-8 --repeat 3",
    facts: [
      ...factsFromManifest(randomxManifest, randomxDockerfile),
      ["baseline", "RandomX light-mode fixtures · externally cross-checked"],
      ["completion", "byte-for-byte vs judge fixtures"],
      ["last real run", "100% completion · claude-opus-4-8"],
    ],
    vectors: randomxVectors(),
    filesKey: "mining/randomx",
    files: filesFor("mining/randomx"),
    source: "benchmarks/mining/randomx/",
    outputExample: {
      rows: [
        { harness: "claude-code", model: "claude-opus-4-8", completion: 100, score: null, costUsd: 3.86, wallClockSeconds: 912.4, tokensIn: 8420, tokensOut: 41280 },
        { harness: "claude-code-ruflo", model: "claude-opus-4-8", completion: 58, score: null, costUsd: 4.21, wallClockSeconds: 1003.7, tokensIn: 9110, tokensOut: 38640 },
      ],
      testResult: { passed: 8, failed: 0, total: 8, completion: 100, failures: [] },
      note: "Byte-for-byte parity against canonical RandomX fixtures. A single floating-point divergence anywhere in the VM drops the digest and completion falls to 58%.",
    },
  },
  examples: {
    slug: "examples / sha256-node · -ruby · -python",
    title: "Iterated SHA-256 — language templates",
    chips: [["lang", "node"], ["lang", "ruby"], ["lang", "python"]],
    summary:
      "A minimal iterated SHA-256 kernel, one task per pinned image — the copy-paste templates for bringing a new language toolchain in via Docker. The agent's build.sh just emits an executable solve (a shebang wrapper for interpreted languages), the same build.sh → solve contract the Swift and C++ benchmarks use. The files below are the node variant.",
    run: "npm install && npm run build\n# one task per language image — swap the slug:\n./bin/metabench run --harness codex --benchmark examples/sha256-node\n./bin/metabench run --harness opencode --benchmark examples/sha256-ruby\n./bin/metabench run --harness codex --benchmark examples/sha256-python",
    facts: [["images", exampleImages], ...factsFromManifest(sha256Manifest, sha256NodeDockerfile)],
    filesKey: "examples/sha256-node",
    files: filesFor("examples/sha256-node"),
    source: "benchmarks/examples/sha256-{node,ruby,python}/",
    outputExample: {
      rows: [
        { harness: "codex", model: "gpt-5.5", completion: 100, score: null, costUsd: 0.52, wallClockSeconds: 41.2, tokensIn: 3120, tokensOut: 1840 },
        { harness: "opencode", model: "gpt-5.5", completion: 100, score: null, costUsd: 0.37, wallClockSeconds: 33.8, tokensIn: 2980, tokensOut: 1620 },
      ],
      testResult: { passed: 1, failed: 0, total: 1, completion: 100, failures: [] },
      note: "Parity-only: the judge compares the agent's iterated-SHA-256 output to expected digests. No score scalar — completion is the only metric.",
    },
  },
  coingen: {
    slug: "coingen / cn0 · cn1",
    title: "CryptoNight v0 / v1 — Swift",
    chips: [["lang", "swift"], ["", "docker · isolated"], ["", "parity vs Monero"]],
    summary:
      "CryptoNight v0 / v1 mining hashes in Swift — now containerized and isolated like the rest. The agent builds offline and is checked byte-for-byte against canonical Monero CryptoNight fixtures (cn/0 + cn/1). The files below are the cn/1 variant.",
    run: "npm install && npm run build\n./bin/metabench run --harness codex --benchmark coingen/cn1",
    facts: factsFromManifest(cnManifest, cnDockerfile),
    filesKey: "coingen/cn1",
    files: filesFor("coingen/cn1"),
    source: "benchmarks/coingen/{cn0,cn1}/",
    outputExample: {
      rows: [
        { harness: "codex", model: "gpt-5.5", completion: 100, score: null, costUsd: 1.14, wallClockSeconds: 187.3, tokensIn: 5240, tokensOut: 9120 },
        { harness: "claude-code", model: "claude-opus-4-8", completion: 100, score: null, costUsd: 2.81, wallClockSeconds: 642.0, tokensIn: 4760, tokensOut: 22880 },
      ],
      testResult: { passed: 6, failed: 0, total: 6, completion: 100, failures: [] },
      note: "CryptoNight v0 / v1 hashes checked byte-for-byte against canonical Monero fixtures. Both harnesses reached full parity offline.",
    },
  },
  "kingdomslashers/pathways": {
    slug: "kingdomslashers / pathways",
    title: M(kingdomSlashersManifest).title,
    chips: [["lang", "json"], ["", "vision · path tracing"], ["", "docker · isolated"]],
    summary:
      "A visual path-tracing benchmark built from KingdomSlashers levels. The agent sees five 1536x1024 background images plus level metadata, writes paths.json with route polylines, and the judge compares those paths to human-approved fixtures using sampled geometric distance and path-count similarity.",
    run: "npm install && npm run build\n./bin/metabench run --harness codex --benchmark kingdomslashers/pathways\n./bin/metabench run --harness claude-code --benchmark kingdomslashers/pathways",
    facts: [
      ...factsFromManifest(kingdomSlashersManifest, kingdomSlashersDockerfile),
      ["real run · codex", "42% completion · score 42 · 138.1s · 29.4k in + 201.2k cached / 3.7k out"],
      ["real run · claude-code", "70.6% completion · score 71 · 1029.0s · 3.2k in / 59.4k out · $3.477"],
      ["input fixtures", "5 map PNGs · levels.json metadata"],
      ["grading fixtures", "judge/expected-paths.json"],
      ["human path points", "73 · 71/71 · 51/58 · 40/58 · 43/44"],
      ["completion", "sampled polyline distance vs human-approved paths"],
      ["scoring", "integer path-geometry score · 0-100"],
    ],
    filesKey: "kingdomslashers/pathways",
    files: filesFor("kingdomslashers/pathways"),
    source: "benchmarks/kingdomslashers/pathways/",
    outputExample: {
      rows: [
        { harness: "codex", model: "codex-cli 0.142.0", completion: 42, score: 42, costUsd: 0, wallClockSeconds: 138.1, tokensIn: 29410, tokensOut: 3677 },
        { harness: "claude-code", model: "claude-opus-4-8", completion: 70.6, score: 71, costUsd: 3.48, wallClockSeconds: 1029.0, tokensIn: 3224, tokensOut: 59414 },
      ],
      testResult: { passed: 3, failed: 2, total: 5, completion: 70.6, score: 71, scoreLabel: "path geometry", failures: ["map 3: path count mismatch (2 vs 3)", "map 5: polyline distance 41.2% off"] },
      note: "Scored benchmark: the judge samples each generated polyline against human-approved routes. Codex was 7.5× faster but reached 42%; Claude Code scored 71 at higher cost.",
    },
  },
  "deepswe/anko-default-function-arguments": {
    slug: "deepswe / anko-default-function-arguments",
    title: M(deepsweAnkoManifest).title,
    chips: [["lang", "go"], ["", "git workspace"], ["", "DeepSWE-derived"]],
    summary:
      "A compact DeepSWE adaptation that starts from a pinned `mattn/anko` Git checkout. Metabench materializes the repo once, removes `.git`, then asks the agent to add default function argument support while the judge checks the solved files and history-stripping contract.",
    run: "npm install && npm run build\n./bin/metabench run --harness codex --benchmark deepswe/anko-default-function-arguments\n./bin/metabench run --harness echo --benchmark deepswe/anko-default-function-arguments --repeat 1",
    facts: [
      ...factsFromManifest(deepsweAnkoManifest, deepsweAnkoDockerfile),
      ["upstream task", "datacurve-ai/deep-swe · anko-default-function-arguments"],
      ["base repo", "github.com/mattn/anko · 9d2d84bb1564"],
      ["echo validation", "100% completion · history=strip"],
    ],
    filesKey: "deepswe/anko-default-function-arguments",
    files: filesFor("deepswe/anko-default-function-arguments"),
    source: "benchmarks/deepswe/anko-default-function-arguments/",
    outputExample: {
      rows: [
        { harness: "echo", completion: 100, score: null, costUsd: 0, wallClockSeconds: 4.1 },
        { harness: "codex", model: "gpt-5.5", completion: 100, score: null, costUsd: 0.94, wallClockSeconds: 96.4, tokensIn: 4180, tokensOut: 3260 },
      ],
      testResult: { passed: 1, failed: 0, total: 1, completion: 100, failures: [] },
      note: "echo adapter validation confirms the contract wiring scores 100% (history=strip). A real codex run solved the default-arguments feature without regenerating parser artifacts.",
    },
  },
  "terminal-bench/swe-bench-astropy-separability": {
    slug: "terminal-bench / swe-bench-astropy-separability",
    title: M(terminalBenchAstropyManifest).title,
    chips: [["lang", "python"], ["", "git workspace"], ["", "Terminal-Bench-derived"]],
    summary:
      "A Terminal-Bench adaptation of the Astropy nested CompoundModel separability bug. The workspace comes from a pinned `astropy/astropy` checkout with history stripped; the judge verifies the specific matrix-preservation fix and the absence of `.git`.",
    run: "npm install && npm run build\n./bin/metabench run --harness codex --benchmark terminal-bench/swe-bench-astropy-separability\n./bin/metabench run --harness echo --benchmark terminal-bench/swe-bench-astropy-separability --repeat 1",
    facts: [
      ...factsFromManifest(terminalBenchAstropyManifest, terminalBenchAstropyDockerfile),
      ["upstream task", "harbor-framework/terminal-bench · swe-bench-astropy-1"],
      ["base repo", "github.com/astropy/astropy · d16bfe05a744"],
      ["echo validation", "100% completion · history=strip"],
    ],
    filesKey: "terminal-bench/swe-bench-astropy-separability",
    files: filesFor("terminal-bench/swe-bench-astropy-separability"),
    source: "benchmarks/terminal-bench/swe-bench-astropy-separability/",
    outputExample: {
      rows: [
        { harness: "echo", completion: 100, score: null, costUsd: 0, wallClockSeconds: 6.8 },
        { harness: "codex", model: "gpt-5.5", completion: 100, score: null, costUsd: 1.32, wallClockSeconds: 148.7, tokensIn: 6210, tokensOut: 4840 },
      ],
      testResult: { passed: 1, failed: 0, total: 1, completion: 100, failures: [] },
      note: "echo adapter validates history-stripping and the separability fix contract. A real codex run fixed the nested CompoundModel matrix-preservation bug.",
    },
  },
  "diagnostics/hello": {
    slug: "diagnostics / hello",
    title: M(helloManifest).title,
    chips: [["host", "host-only"]],
    summary: "The trivial host-path smoke test — write a file, verify it. Proves the pipeline end to end without Docker.",
    run: "npm install && npm run build\n./bin/metabench run --harness codex --benchmark diagnostics/hello --no-docker",
    facts: factsFromManifest(helloManifest),
    filesKey: "diagnostics/hello",
    files: filesFor("diagnostics/hello"),
    source: "benchmarks/diagnostics/hello/",
    outputExample: {
      rows: [
        { harness: "echo", completion: 100, score: null, costUsd: 0, wallClockSeconds: 0.12 },
        { harness: "codex", model: "gpt-5.5", completion: 100, score: null, costUsd: 0.03, wallClockSeconds: 2.4, tokensIn: 840, tokensOut: 120 },
      ],
      testResult: { passed: 1, failed: 0, total: 1, completion: 100, failures: [] },
      note: "Host-only smoke test. The judge verifies the agent wrote the expected file. Proves the full pipeline — harness, judge, results — without Docker.",
    },
  },
};
