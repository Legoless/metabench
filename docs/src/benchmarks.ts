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

import sha256Manifest from "../../benchmarks/examples/sha256-node/benchmark.json";
import sha256NodeDockerfile from "../../benchmarks/examples/sha256-node/Dockerfile?raw";
import sha256PythonManifest from "../../benchmarks/examples/sha256-python/benchmark.json";
import sha256PythonDockerfile from "../../benchmarks/examples/sha256-python/Dockerfile?raw";
import sha256RubyManifest from "../../benchmarks/examples/sha256-ruby/benchmark.json";
import sha256RubyDockerfile from "../../benchmarks/examples/sha256-ruby/Dockerfile?raw";

import cnManifest from "../../benchmarks/coingen/cn1/benchmark.json";
import cnDockerfile from "../../benchmarks/coingen/cn1/Dockerfile?raw";

import kingdomSlashersManifest from "../../benchmarks/kingdomslashers/pathways/benchmark.json";
import kingdomSlashersDockerfile from "../../benchmarks/kingdomslashers/pathways/Dockerfile?raw";

import deepsweAnkoManifest from "../../benchmarks/deepswe/anko-default-function-arguments/benchmark.json";
import deepsweAnkoDockerfile from "../../benchmarks/deepswe/anko-default-function-arguments/Dockerfile?raw";

import terminalBenchAstropyManifest from "../../benchmarks/terminal-bench/swe-bench-astropy-separability/benchmark.json";
import terminalBenchAstropyDockerfile from "../../benchmarks/terminal-bench/swe-bench-astropy-separability/Dockerfile?raw";

// ── types ────────────────────────────────────────────────────────────────
interface Manifest {
  suite: string;
  id: string;
  title: string;
  description?: string;
  language?: string;
  output?: { files?: string[]; includeWorkspace?: boolean };
  workspace?: {
    type?: "filesystem" | "git";
    path?: string;
    source?: string;
    ref?: string;
    history?: "strip" | "squash" | "keep";
  };
  judge?: { command?: string; sandbox?: boolean };
  network?: { mode?: "open" | "model-apis" | "none" };
  docker?: { enabled?: boolean; prepare?: string; target?: string; reference_target?: string; run_args?: string[] };
}
export interface BenchFile {
  path: string;
  content: string | null;
  held?: boolean;
  mediaType?: string;
  previewUrl?: string;
}
export interface Tag {
  label: string;
  kind?: "lang";
}
export interface BenchCard {
  id: string;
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
  filesKey: string;
  files: BenchFile[];
  source: string;
  outputExamples?: OutputExample[];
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
  date: string;
  rows: OutputExampleRow[];
  testResult: {
    passed: number;
    failed: number;
    total: number;
    completion: number;
    score?: number;
    failures: string[];
  };
}

const M = (x: unknown) => x as Manifest;
const filesFor = (key: string): BenchFile[] => benchFiles[key] ?? [];
const benchId = (manifest: unknown) => M(manifest).id;
const benchPath = (manifest: unknown) => {
  const m = M(manifest);
  return `${m.suite}/${m.id}`;
};

const RANDOMX_ID = benchId(randomxManifest);
const RANDOMX_PATH = benchPath(randomxManifest);
const SHA256_NODE_ID = benchId(sha256Manifest);
const SHA256_NODE_PATH = benchPath(sha256Manifest);
const SHA256_PYTHON_ID = benchId(sha256PythonManifest);
const SHA256_PYTHON_PATH = benchPath(sha256PythonManifest);
const SHA256_RUBY_ID = benchId(sha256RubyManifest);
const SHA256_RUBY_PATH = benchPath(sha256RubyManifest);
const CN1_ID = benchId(cnManifest);
const CN1_PATH = benchPath(cnManifest);
const KINGDOMSLASHERS_ID = benchId(kingdomSlashersManifest);
const KINGDOMSLASHERS_PATH = benchPath(kingdomSlashersManifest);
const DEEPSWE_ANKO_ID = benchId(deepsweAnkoManifest);
const DEEPSWE_ANKO_PATH = benchPath(deepsweAnkoManifest);
const TERMINAL_BENCH_ASTROPY_ID = benchId(terminalBenchAstropyManifest);
const TERMINAL_BENCH_ASTROPY_PATH = benchPath(terminalBenchAstropyManifest);

const BENCHMARK_ROUTE_ALIASES: Record<string, string> = {
  [RANDOMX_PATH]: RANDOMX_ID,
  examples: SHA256_NODE_ID,
  [SHA256_NODE_PATH]: SHA256_NODE_ID,
  [SHA256_PYTHON_PATH]: SHA256_PYTHON_ID,
  [SHA256_RUBY_PATH]: SHA256_RUBY_ID,
  coingen: CN1_ID,
  [CN1_PATH]: CN1_ID,
  [KINGDOMSLASHERS_PATH]: KINGDOMSLASHERS_ID,
  [DEEPSWE_ANKO_PATH]: DEEPSWE_ANKO_ID,
  [TERMINAL_BENCH_ASTROPY_PATH]: TERMINAL_BENCH_ASTROPY_ID,
};

export function canonicalBenchmarkId(key: string): string {
  return BENCHMARK_ROUTE_ALIASES[key] ?? key;
}

// ── derive facts straight from the manifest + Dockerfile ───────────────────
function deriveDockerfile(df?: string) {
  if (!df) return {} as { image?: string; refTag?: string };
  const image = df.match(/^FROM\s+(\S+)/m)?.[1];
  const refTag = df.match(/RANDOMX_TAG=(\S+)/)?.[1];
  return { image, refTag };
}

function factsFromManifest(manifest: unknown, df?: string): [string, string][] {
  const m = M(manifest);
  const { image, refTag } = deriveDockerfile(df);
  const facts: [string, string][] = [];
  if (m.language) facts.push(["language", m.language]);
  if (image) facts.push(["image", image]);
  if (m.output?.files?.length) facts.push(["agent produces", m.output.files.join(" · ")]);
  if (m.workspace?.type === "git" && m.workspace.source) {
    const repo = m.workspace;
    const source = repo.source!.replace(/^https:\/\/github\.com\//, "github:");
    const ref = repo.ref ? `@${repo.ref.slice(0, 12)}` : "@default HEAD";
    facts.push(["workspace repo", `${source}${ref} · history=${repo.history ?? "strip"}`]);
  }
  if (refTag) facts.push(["upstream", `tevador/RandomX ${refTag} C++`]);
  return facts;
}

// ── the registry: cards (presentation) + details (live data) ───────────────
export const BENCH_CARDS: BenchCard[] = [
  {
    id: RANDOMX_ID,
    name: "mining/randomx",
    featured: true,
    desc: "RandomX — Monero's CPU proof-of-work. The agent implements the full VM (256 MiB Argon2d cache, AES generators, eight 256-instruction programs, IEEE-754 float ops) and is checked byte-for-byte against canonical fixtures.",
    tags: [{ label: "swift", kind: "lang" }],
  },
  {
    id: SHA256_NODE_ID,
    name: "examples/sha256-node",
    desc: "A minimal iterated-SHA-256 Node benchmark — the copy-paste template for bringing a pinned language toolchain via Docker.",
    tags: [{ label: "node", kind: "lang" }],
  },
  {
    id: SHA256_PYTHON_ID,
    name: "examples/sha256-python",
    desc: M(sha256PythonManifest).description ?? "A minimal iterated-SHA-256 Python benchmark.",
    tags: [{ label: "python", kind: "lang" }],
  },
  {
    id: SHA256_RUBY_ID,
    name: "examples/sha256-ruby",
    desc: M(sha256RubyManifest).description ?? "A minimal iterated-SHA-256 Ruby benchmark.",
    tags: [{ label: "ruby", kind: "lang" }],
  },
  {
    id: CN1_ID,
    name: "coingen/cn0 · coingen/cn1",
    desc: "CryptoNight v0 / v1 mining hashes in Swift — now containerized and isolated like the rest. The agent builds offline and is checked byte-for-byte against canonical Monero CryptoNight fixtures (cn/0 + cn/1).",
    tags: [{ label: "swift", kind: "lang" }],
  },
  {
    id: KINGDOMSLASHERS_ID,
    name: "kingdomslashers/pathways",
    desc: "Trace enemy path centerlines from five KingdomSlashers map backgrounds. The judge matches named paths and scores their geometry and travel direction against human-approved routes.",
    tags: [{ label: "json", kind: "lang" }],
  },
  {
    id: DEEPSWE_ANKO_ID,
    name: "deepswe/anko-default-function-arguments",
    desc: "A DeepSWE-derived Anko task: clone a pinned upstream Go repo, strip git history, then add default function-argument support without regenerating parser artifacts.",
    tags: [{ label: "go", kind: "lang" }],
  },
  {
    id: TERMINAL_BENCH_ASTROPY_ID,
    name: "terminal-bench/swe-bench-astropy-separability",
    desc: "A Terminal-Bench-derived Astropy debugging task: clone the pinned Astropy repo, strip git history, and fix nested CompoundModel separability.",
    tags: [{ label: "python", kind: "lang" }],
  },
];

export const BENCH_DETAIL: Record<string, BenchDetail> = {
  [RANDOMX_ID]: {
    slug: "mining / randomx · sample",
    title: M(randomxManifest).title,
    chips: [["lang", "swift"]],
    summary: M(randomxManifest).description ??
      "RandomX is Monero's CPU proof-of-work, live since network upgrade v12 (Nov 2019). The agent implements the full VM in pure Swift — a 256 MiB Argon2d-derived cache, AES round generators, eight 256-instruction programs run 2048× each, and IEEE-754 float ops — then is checked byte-for-byte against canonical fixtures. Floating-point divergence anywhere in the VM produces a wrong digest, so completion drops instead of receiving partial credit.",
    run: `metabench run --harness claude-code --benchmark ${RANDOMX_PATH}`,
    facts: factsFromManifest(randomxManifest, randomxDockerfile),
    filesKey: RANDOMX_PATH,
    files: filesFor(RANDOMX_PATH),
    source: `benchmarks/${RANDOMX_PATH}/`,
    outputExamples: [{
      date: "2026-07-14",
      rows: [
        { harness: "claude-code", model: "claude-fable-5", completion: 0, score: null, costUsd: 16.65, wallClockSeconds: 3449.8, tokensIn: 473, tokensOut: 313779 },
        { harness: "codex", model: "gpt-5.6-sol", completion: 100, score: null, costUsd: 7.48, wallClockSeconds: 2314.5, tokensIn: 232245, tokensOut: 45459 },
      ],
      testResult: { passed: 0, failed: 10, total: 10, completion: 0, failures: ["claude-code: Fable 5 safeguards refused RandomX as cyber; no files changed and grading was skipped"] },
    }],
  },
  [SHA256_NODE_ID]: {
    slug: "examples / sha256-node",
    title: "Iterated SHA-256 — Node",
    chips: [["lang", "node"]],
    summary: M(sha256Manifest).description ??
      "A minimal iterated SHA-256 kernel for Node in a pinned Docker image. The agent's build.sh emits an executable solve, the same build.sh → solve contract the Swift and C++ benchmarks use.",
    run: `metabench run --harness codex --benchmark ${SHA256_NODE_PATH}`,
    facts: factsFromManifest(sha256Manifest, sha256NodeDockerfile),
    filesKey: SHA256_NODE_PATH,
    files: filesFor(SHA256_NODE_PATH),
    source: `benchmarks/${SHA256_NODE_PATH}/`,
    outputExamples: [{
      date: "2026-07-11",
      rows: [
        { harness: "claude-code", model: "claude-opus-4-8", completion: 100, score: null, costUsd: 0.47, wallClockSeconds: 139.3, tokensIn: 2475, tokensOut: 10301 },
        { harness: "codex", model: "gpt-5.5", completion: 100, score: null, costUsd: 0.26, wallClockSeconds: 58.0, tokensIn: 19234, tokensOut: 3277 },
      ],
      testResult: { passed: 1, failed: 0, total: 1, completion: 100, failures: [] },
    }, {
      date: "2026-07-12",
      rows: [
        { harness: "claude-code", model: "claude-opus-4-8", completion: 100, score: null, costUsd: 0.36, wallClockSeconds: 106.7, tokensIn: 2475, tokensOut: 7420 },
        { harness: "codex", model: "gpt-5.5", completion: 100, score: null, costUsd: 0.26, wallClockSeconds: 37.4, tokensIn: 31336, tokensOut: 2147 },
      ],
      testResult: { passed: 1, failed: 0, total: 1, completion: 100, failures: [] },
    }, {
      date: "2026-07-13",
      rows: [
        { harness: "claude-code", model: "claude-fable-5", completion: 100, score: null, costUsd: 1.24, wallClockSeconds: 189.9, tokensIn: 16, tokensOut: 12154 },
        { harness: "codex", model: "gpt-5.6-sol", completion: 100, score: null, costUsd: 0.22, wallClockSeconds: 59.0, tokensIn: 15478, tokensOut: 3601 },
      ],
      testResult: { passed: 1, failed: 0, total: 1, completion: 100, failures: [] },
    }],
  },
  [SHA256_PYTHON_ID]: {
    slug: "examples / sha256-python",
    title: M(sha256PythonManifest).title,
    chips: [["lang", "python"]],
    summary: M(sha256PythonManifest).description ?? "A minimal iterated SHA-256 Python benchmark.",
    run: `metabench run --harness codex --benchmark ${SHA256_PYTHON_PATH}`,
    facts: factsFromManifest(sha256PythonManifest, sha256PythonDockerfile),
    filesKey: SHA256_PYTHON_PATH,
    files: filesFor(SHA256_PYTHON_PATH),
    source: `benchmarks/${SHA256_PYTHON_PATH}/`,
    outputExamples: [{
      date: "2026-07-13",
      rows: [
        { harness: "claude-code", model: "claude-fable-5", completion: 100, score: null, costUsd: 0.67, wallClockSeconds: 109.7, tokensIn: 12, tokensOut: 6955 },
        { harness: "codex", model: "gpt-5.6-sol", completion: 100, score: null, costUsd: 0.27, wallClockSeconds: 122.3, tokensIn: 16571, tokensOut: 4025 },
      ],
      testResult: { passed: 1, failed: 0, total: 1, completion: 100, failures: [] },
    }],
  },
  [SHA256_RUBY_ID]: {
    slug: "examples / sha256-ruby",
    title: M(sha256RubyManifest).title,
    chips: [["lang", "ruby"]],
    summary: M(sha256RubyManifest).description ?? "A minimal iterated SHA-256 Ruby benchmark.",
    run: `metabench run --harness codex --benchmark ${SHA256_RUBY_PATH}`,
    facts: factsFromManifest(sha256RubyManifest, sha256RubyDockerfile),
    filesKey: SHA256_RUBY_PATH,
    files: filesFor(SHA256_RUBY_PATH),
    source: `benchmarks/${SHA256_RUBY_PATH}/`,
    outputExamples: [{
      date: "2026-07-13",
      rows: [
        { harness: "claude-code", model: "claude-fable-5", completion: 100, score: null, costUsd: 0.57, wallClockSeconds: 97.5, tokensIn: 16, tokensOut: 5111 },
        { harness: "codex", model: "gpt-5.6-sol", completion: 100, score: null, costUsd: 0.18, wallClockSeconds: 61.9, tokensIn: 13996, tokensOut: 2566 },
      ],
      testResult: { passed: 1, failed: 0, total: 1, completion: 100, failures: [] },
    }],
  },
  [CN1_ID]: {
    slug: "coingen / cn0 · cn1",
    title: "CryptoNight v0 / v1 — Swift",
    chips: [["lang", "swift"]],
    summary: M(cnManifest).description ??
      "CryptoNight v0 / v1 mining hashes in Swift — now containerized and isolated like the rest. The agent builds offline and is checked byte-for-byte against canonical Monero CryptoNight fixtures (cn/0 + cn/1). The files below are the cn/1 variant.",
    run: `metabench run --harness codex --benchmark ${CN1_PATH}`,
    facts: factsFromManifest(cnManifest, cnDockerfile),
    filesKey: CN1_PATH,
    files: filesFor(CN1_PATH),
    source: "benchmarks/coingen/{cn0,cn1}/",
    outputExamples: [{
      date: "2026-07-11",
      rows: [
        { harness: "claude-code", model: "claude-opus-4-8", completion: 100, score: null, costUsd: 15.82, wallClockSeconds: 3060.1, tokensIn: 3993, tokensOut: 236210 },
        { harness: "codex", model: "gpt-5.5", completion: 100, score: null, costUsd: 5.81, wallClockSeconds: 810.0, tokensIn: 320071, tokensOut: 47579 },
      ],
      testResult: { passed: 6, failed: 0, total: 6, completion: 100, failures: [] },
    }, {
      date: "2026-07-12",
      rows: [
        { harness: "claude-code", model: "claude-opus-4-8", completion: 100, score: null, costUsd: 17.72, wallClockSeconds: 2778.5, tokensIn: 20522, tokensOut: 194142 },
        { harness: "codex", model: "gpt-5.5", completion: 100, score: null, costUsd: 4.62, wallClockSeconds: 552.7, tokensIn: 423687, tokensOut: 41083 },
      ],
      testResult: { passed: 6, failed: 0, total: 6, completion: 100, failures: [] },
    }, {
      date: "2026-07-13",
      rows: [
        { harness: "claude-code", model: "claude-fable-5", completion: 0, score: null, costUsd: 0.17, wallClockSeconds: 29.0, tokensIn: 2, tokensOut: 1108 },
        { harness: "codex", model: "gpt-5.6-sol", completion: 100, score: null, costUsd: 2.72, wallClockSeconds: 541.1, tokensIn: 139542, tokensOut: 14968 },
      ],
      testResult: { passed: 0, failed: 6, total: 6, completion: 0, failures: ["claude-code: Fable 5 safeguards refused the CryptoNight task; grading skipped"] },
    }],
  },
  [KINGDOMSLASHERS_ID]: {
    slug: "kingdomslashers / pathways",
    title: M(kingdomSlashersManifest).title,
    chips: [["lang", "json"]],
    summary: M(kingdomSlashersManifest).description ??
      "A visual path-tracing benchmark built from KingdomSlashers levels. The agent sees five 1536x1024 background images plus level metadata, writes paths.json with named route polylines, and the judge compares their geometry and travel direction to human-approved fixtures.",
    run: `metabench run --harness codex --benchmark ${KINGDOMSLASHERS_PATH}`,
    facts: factsFromManifest(kingdomSlashersManifest, kingdomSlashersDockerfile),
    filesKey: KINGDOMSLASHERS_PATH,
    files: filesFor(KINGDOMSLASHERS_PATH),
    source: `benchmarks/${KINGDOMSLASHERS_PATH}/`,
    outputExamples: [{
      date: "2026-07-14",
      rows: [
        { harness: "claude-code", model: "claude-fable-5", completion: 79.4, score: null, costUsd: 18.47, wallClockSeconds: 2488.4, tokensIn: 180, tokensOut: 99691 },
        { harness: "codex", model: "gpt-5.6-sol", completion: 47.4, score: null, costUsd: 3.15, wallClockSeconds: 1540.1, tokensIn: 229961, tokensOut: 29597 },
      ],
      testResult: { passed: 397, failed: 103, total: 500, completion: 79.4, failures: [] },
    }],
  },
  [DEEPSWE_ANKO_ID]: {
    slug: "deepswe / anko-default-function-arguments",
    title: M(deepsweAnkoManifest).title,
    chips: [["lang", "go"]],
    summary: M(deepsweAnkoManifest).description ??
      "A compact DeepSWE adaptation that starts from a pinned `mattn/anko` Git checkout. Metabench materializes the repo once, removes `.git`, then asks the agent to add default function argument support while the judge checks the solved files and history-stripping contract.",
    run: `metabench run --harness codex --benchmark ${DEEPSWE_ANKO_PATH}`,
    facts: factsFromManifest(deepsweAnkoManifest, deepsweAnkoDockerfile),
    filesKey: DEEPSWE_ANKO_PATH,
    files: filesFor(DEEPSWE_ANKO_PATH),
    source: `benchmarks/${DEEPSWE_ANKO_PATH}/`,
    outputExamples: [{
      date: "2026-07-14",
      rows: [
        { harness: "claude-code", model: "claude-fable-5", completion: 0, score: null, costUsd: 19.85, wallClockSeconds: 2397.1, tokensIn: 91, tokensOut: 164279 },
        { harness: "codex", model: "gpt-5.6-sol", completion: 100, score: null, costUsd: 3.14, wallClockSeconds: 770.5, tokensIn: 119878, tokensOut: 21342 },
      ],
      testResult: { passed: 0, failed: 17, total: 17, completion: 0, failures: ["claude-code: omitted required core/core.go and declared five out-of-contract files; grading skipped"] },
    }],
  },
  [TERMINAL_BENCH_ASTROPY_ID]: {
    slug: "terminal-bench / swe-bench-astropy-separability",
    title: M(terminalBenchAstropyManifest).title,
    chips: [["lang", "python"]],
    summary: M(terminalBenchAstropyManifest).description ??
      "A Terminal-Bench adaptation of the Astropy nested CompoundModel separability bug. The workspace comes from a pinned `astropy/astropy` checkout with history stripped; the judge verifies the specific matrix-preservation fix and the absence of `.git`.",
    run: `metabench run --harness codex --benchmark ${TERMINAL_BENCH_ASTROPY_PATH}`,
    facts: factsFromManifest(terminalBenchAstropyManifest, terminalBenchAstropyDockerfile),
    filesKey: TERMINAL_BENCH_ASTROPY_PATH,
    files: filesFor(TERMINAL_BENCH_ASTROPY_PATH),
    source: `benchmarks/${TERMINAL_BENCH_ASTROPY_PATH}/`,
    outputExamples: [{
      date: "2026-07-14",
      rows: [
        { harness: "claude-code", model: "claude-fable-5", completion: 100, score: null, costUsd: 3.14, wallClockSeconds: 513.2, tokensIn: 68, tokensOut: 22834 },
        { harness: "codex", model: "gpt-5.6-sol", completion: 100, score: null, costUsd: 0.61, wallClockSeconds: 265.1, tokensIn: 30350, tokensOut: 6826 },
      ],
      testResult: { passed: 5, failed: 0, total: 5, completion: 100, failures: [] },
    }],
  },
};
