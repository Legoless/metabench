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

import randomxOpenManifest from "../../benchmarks/mining/randomx-open/benchmark.json";
import randomxOpenDockerfile from "../../benchmarks/mining/randomx-open/Dockerfile?raw";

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
interface Track {
  id: string;
  language?: string;
  agent_must_produce?: string[];
  workspace_repo?: { source?: string; ref?: string; history?: "strip" | "squash" | "keep" };
  respond_command?: string;
  judge_command?: string;
  test_command?: string;
  reference?: unknown;
}
interface Manifest {
  suite: string;
  task: string;
  title: string;
  budgets?: { wall_clock_seconds?: number; tokens_in?: number; tokens_out?: number; cost_usd?: number };
  network?: { mode?: "open" | "model-apis" | "none"; sandbox?: boolean };
  tracks?: Track[];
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
  const t = m.tracks?.[0];
  const { image, refTag } = deriveDockerfile(df);
  const facts: [string, string][] = [];
  if (t?.language) facts.push(["language", t.language]);
  if (image) facts.push(["image", image]);
  if (t?.agent_must_produce?.length) facts.push(["agent produces", t.agent_must_produce.join(" · ")]);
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
      t.test_command && (t.test_command.startsWith("judge/run.sh") ? "judge/run.sh" : "test"),
    ]
      .filter(Boolean)
      .join(" → ");
    facts.push(["track", `${t.id}${flow ? " — " + flow : ""}`]);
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
    tags: [{ label: "swift", kind: "lang" }, { label: "parity vs MiningKit · tevador C++" }],
  },
  {
    key: "mining/randomx-open",
    name: "mining/randomx-open",
    desc: "The same RandomX algorithm, open stack — implement it in any pinned toolchain (C / C++ / Rust / Go / Swift). Completion comes from byte-for-byte fixture grading.",
    tags: [{ label: "polyglot", kind: "lang" }, { label: "completion · fixture graded" }],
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
      ["baseline", "MiningKit Swift · rx/0 light — Swift-vs-Swift fixture source"],
      ["completion", "byte-for-byte vs judge fixtures"],
      ["last real run", "100% completion · claude-opus-4-8"],
    ],
    vectors: randomxVectors(),
    filesKey: "mining/randomx",
    files: filesFor("mining/randomx"),
    source: "benchmarks/mining/randomx/",
  },
  "mining/randomx-open": {
    slug: "mining / randomx-open",
    title: M(randomxOpenManifest).title,
    chips: [["lang", "polyglot"], ["", "docker · isolated"], ["", "fixture graded"]],
    summary:
      "The same RandomX algorithm as the Swift sample, but an open stack — implement it in any pinned toolchain (C / C++ / Rust / Go / Swift). Same byte-for-byte parity check, same judge/run.sh contract, and the report records completion plus cost.",
    run: "npm install && npm run build\n./bin/metabench run --harness codex --benchmark mining/randomx-open",
    facts: factsFromManifest(randomxOpenManifest, randomxOpenDockerfile),
    filesKey: "mining/randomx-open",
    files: filesFor("mining/randomx-open"),
    source: "benchmarks/mining/randomx-open/",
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
  },
};
