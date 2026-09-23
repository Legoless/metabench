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

import factorialZerosManifest from "../../benchmarks/apps/factorial-zeros/benchmark.json";
import factorialZerosDockerfile from "../../benchmarks/apps/factorial-zeros/Dockerfile?raw";

import sha256Manifest from "../../benchmarks/examples/sha256-node/benchmark.json";
import sha256NodeDockerfile from "../../benchmarks/examples/sha256-node/Dockerfile?raw";
import sha256PythonManifest from "../../benchmarks/examples/sha256-python/benchmark.json";
import sha256PythonDockerfile from "../../benchmarks/examples/sha256-python/Dockerfile?raw";
import sha256RubyManifest from "../../benchmarks/examples/sha256-ruby/benchmark.json";
import sha256RubyDockerfile from "../../benchmarks/examples/sha256-ruby/Dockerfile?raw";

import bytesizeManifest from "../../benchmarks/robustness/bytesize/benchmark.json";
import bytesizeDockerfile from "../../benchmarks/robustness/bytesize/Dockerfile?raw";

import eddieBotUiManifest from "../../benchmarks/github/eddiebotui-readme-typo/benchmark.json";
import eddieBotUiDockerfile from "../../benchmarks/github/eddiebotui-readme-typo/Dockerfile?raw";
import tyraCraftManifest from "../../benchmarks/github/tyracraft-readme-grammar/benchmark.json";
import tyraCraftDockerfile from "../../benchmarks/github/tyracraft-readme-grammar/Dockerfile?raw";

import cn0Manifest from "../../benchmarks/coingen/cn0/benchmark.json";
import cn0Dockerfile from "../../benchmarks/coingen/cn0/Dockerfile?raw";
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
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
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
const FACTORIAL_ZEROS_ID = benchId(factorialZerosManifest);
const FACTORIAL_ZEROS_PATH = benchPath(factorialZerosManifest);
const SHA256_NODE_ID = benchId(sha256Manifest);
const SHA256_NODE_PATH = benchPath(sha256Manifest);
const SHA256_PYTHON_ID = benchId(sha256PythonManifest);
const SHA256_PYTHON_PATH = benchPath(sha256PythonManifest);
const SHA256_RUBY_ID = benchId(sha256RubyManifest);
const SHA256_RUBY_PATH = benchPath(sha256RubyManifest);
const BYTESIZE_ID = benchId(bytesizeManifest);
const BYTESIZE_PATH = benchPath(bytesizeManifest);
const EDDIEBOTUI_ID = benchId(eddieBotUiManifest);
const EDDIEBOTUI_PATH = benchPath(eddieBotUiManifest);
const TYRACRAFT_ID = benchId(tyraCraftManifest);
const TYRACRAFT_PATH = benchPath(tyraCraftManifest);
const CN0_ID = benchId(cn0Manifest);
const CN0_PATH = benchPath(cn0Manifest);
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
  [FACTORIAL_ZEROS_PATH]: FACTORIAL_ZEROS_ID,
  examples: SHA256_NODE_ID,
  [SHA256_NODE_PATH]: SHA256_NODE_ID,
  [SHA256_PYTHON_PATH]: SHA256_PYTHON_ID,
  [SHA256_RUBY_PATH]: SHA256_RUBY_ID,
  [BYTESIZE_PATH]: BYTESIZE_ID,
  [EDDIEBOTUI_PATH]: EDDIEBOTUI_ID,
  [TYRACRAFT_PATH]: TYRACRAFT_ID,
  coingen: CN1_ID,
  [CN0_PATH]: CN0_ID,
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
    id: FACTORIAL_ZEROS_ID,
    name: "apps/factorial-zeros",
    desc: M(factorialZerosManifest).description ?? "An APPS-style trailing-zero counting task.",
    tags: [{ label: "javascript", kind: "lang" }],
  },
  {
    id: SHA256_NODE_ID,
    name: "examples/sha256-node",
    desc: "A minimal iterated-SHA-256 Node benchmark — the copy-paste template for bringing a tagged language toolchain via Docker.",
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
    id: BYTESIZE_ID,
    name: "robustness/bytesize",
    desc: M(bytesizeManifest).description ?? "A decimal byte-size formatting robustness benchmark.",
    tags: [{ label: "javascript", kind: "lang" }],
  },
  {
    id: EDDIEBOTUI_ID,
    name: "github/eddiebotui-readme-typo",
    desc: M(eddieBotUiManifest).description ?? "A pinned GitHub README typo task.",
    tags: [{ label: "markdown", kind: "lang" }],
  },
  {
    id: TYRACRAFT_ID,
    name: "github/tyracraft-readme-grammar",
    desc: M(tyraCraftManifest).description ?? "A pinned GitHub README grammar task.",
    tags: [{ label: "markdown", kind: "lang" }],
  },
  {
    id: CN0_ID,
    name: "coingen/cn0",
    desc: M(cn0Manifest).description ?? "CryptoNight v0 hashing in Swift.",
    tags: [{ label: "swift", kind: "lang" }],
  },
  {
    id: CN1_ID,
    name: "coingen/cn1",
    desc: M(cnManifest).description ?? "CryptoNight v1 hashing in Swift.",
    tags: [{ label: "swift", kind: "lang" }],
  },
  {
    id: KINGDOMSLASHERS_ID,
    name: "kingdomslashers/pathways",
    desc: "Trace enemy path centerlines from five KingdomSlashers map backgrounds. The judge matches each expected path (either naming on two-path levels) and scores their geometry and travel direction against human-approved routes.",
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
    }, {
      date: "2026-07-16",
      rows: [
        { harness: "claude-code", model: "claude-fable-5", completion: 0, score: null, costUsd: 8.1186, wallClockSeconds: 1213.0, tokensIn: 28, tokensOut: 88572 },
        { harness: "codex", model: "gpt-5.6-sol", completion: 100, score: null, costUsd: 11.2695, wallClockSeconds: 2468.7, tokensIn: 249910, tokensOut: 38872 },
      ],
      testResult: { passed: 0, failed: 10, total: 10, completion: 0, failures: ["claude-code: Fable 5 safeguards refused RandomX as cyber after substantial work; no completion JSON, so grading was skipped"] },
    }, {
      date: "2026-07-17",
      rows: [
        { harness: "opencode", model: "openrouter/z-ai/glm-5.2", completion: 0, score: null, costUsd: 0.1941, wallClockSeconds: 1190.8, tokensIn: 19929, tokensOut: 7606 },
      ],
      testResult: { passed: 0, failed: 10, total: 10, completion: 0, failures: ["opencode: GLM 5.2 hit the model's output-length cap after a 27.7k-token reasoning burst while swift-crypto fetches were blocked by the model-apis egress policy; no completion JSON, so grading was skipped"] },
    }, {
      date: "2026-07-21",
      rows: [
        { harness: "kimicode", model: "kimi-code/k3", completion: 0, score: null, costUsd: 9.8378, wallClockSeconds: 9082.1, tokensIn: 309315, tokensOut: 311267, cacheReadTokens: 14136064, cacheCreationTokens: 0 },
      ],
      testResult: { passed: 0, failed: 10, total: 10, completion: 0, failures: ["kimicode: K3 built the full light-mode VM with every primitive verified against ground truth (Blake2b 14/14, AES FIPS-197, Argon2d) but the composed digests diverged from the canonical vectors; graded 0/10"] },
    }],
  },
  [FACTORIAL_ZEROS_ID]: {
    slug: "apps / factorial-zeros",
    title: M(factorialZerosManifest).title,
    chips: [["lang", "javascript"]],
    summary: M(factorialZerosManifest).description ?? "An APPS-style trailing-zero counting task.",
    run: `metabench run --harness codex --benchmark ${FACTORIAL_ZEROS_PATH}`,
    facts: factsFromManifest(factorialZerosManifest, factorialZerosDockerfile),
    filesKey: FACTORIAL_ZEROS_PATH,
    files: filesFor(FACTORIAL_ZEROS_PATH),
    source: `benchmarks/${FACTORIAL_ZEROS_PATH}/`,
    outputExamples: [{
      date: "2026-07-16",
      rows: [
        { harness: "claude-code", model: "claude-fable-5", completion: 100, score: null, costUsd: 0.6305, wallClockSeconds: 112.1, tokensIn: 14, tokensOut: 6077 },
        { harness: "codex", model: "gpt-5.6-sol", completion: 100, score: null, costUsd: 0.1496, wallClockSeconds: 60.2, tokensIn: 13635, tokensOut: 1698 },
      ],
      testResult: { passed: 1, failed: 0, total: 1, completion: 100, failures: [] },
    }, {
      date: "2026-07-17",
      rows: [
        { harness: "opencode", model: "openrouter/z-ai/glm-5.2", completion: 100, score: null, costUsd: 0.0076, wallClockSeconds: 19.4, tokensIn: 2684, tokensOut: 321 },
      ],
      testResult: { passed: 1, failed: 0, total: 1, completion: 100, failures: [] },
    }, {
      date: "2026-07-20",
      rows: [
        { harness: "kimicode", model: "kimi-code/k3", completion: 100, score: null, costUsd: 0.0663, wallClockSeconds: 93.4, tokensIn: 4488, tokensOut: 1382, cacheReadTokens: 107008, cacheCreationTokens: 0 },
      ],
      testResult: { passed: 1, failed: 0, total: 1, completion: 100, failures: [] },
    }, {
      date: "2026-07-22",
      rows: [
        { harness: "grok", model: "grok-4.5", completion: 100, score: null, costUsd: 0.0319, wallClockSeconds: 18.2, tokensIn: 10628, tokensOut: 670, cacheReadTokens: 22016 },
      ],
      testResult: { passed: 1, failed: 0, total: 1, completion: 100, failures: [] },
    }],
  },
  [SHA256_NODE_ID]: {
    slug: "examples / sha256-node",
    title: "Iterated SHA-256 — Node",
    chips: [["lang", "node"]],
    summary: M(sha256Manifest).description ??
      "A minimal iterated SHA-256 kernel for Node in a tagged Docker image. The agent's build.sh emits an executable solve, the same build.sh → solve contract the Swift and C++ benchmarks use.",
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
    }, {
      date: "2026-07-16",
      rows: [
        { harness: "claude-code", model: "claude-fable-5", completion: 100, score: null, costUsd: 1.8993, wallClockSeconds: 385.9, tokensIn: 21, tokensOut: 22809 },
        { harness: "codex", model: "gpt-5.6-sol", completion: 100, score: null, costUsd: 0.3734, wallClockSeconds: 182.8, tokensIn: 19878, tokensOut: 6508 },
      ],
      testResult: { passed: 1, failed: 0, total: 1, completion: 100, failures: [] },
    }, {
      date: "2026-07-17",
      rows: [
        { harness: "opencode", model: "openrouter/z-ai/glm-5.2", completion: 100, score: null, costUsd: 0.012, wallClockSeconds: 32.0, tokensIn: 3536, tokensOut: 439 },
      ],
      testResult: { passed: 1, failed: 0, total: 1, completion: 100, failures: [] },
    }, {
      date: "2026-07-18",
      rows: [
        { harness: "kimicode", model: "kimi-code/k3", completion: 100, score: null, costUsd: 0.0945, wallClockSeconds: 267.922488375, tokensIn: 6250, tokensOut: 1939, cacheReadTokens: 155648, cacheCreationTokens: 0 },
      ],
      testResult: { passed: 1, failed: 0, total: 1, completion: 100, failures: [] },
    }, {
      date: "2026-07-20",
      rows: [
        { harness: "kimicode", model: "kimi-code/k3", completion: 100, score: null, costUsd: 0.1079, wallClockSeconds: 144.4, tokensIn: 9172, tokensOut: 1875, cacheReadTokens: 174336, cacheCreationTokens: 0 },
      ],
      testResult: { passed: 1, failed: 0, total: 1, completion: 100, failures: [] },
    }, {
      date: "2026-07-22",
      rows: [
        { harness: "grok", model: "grok-4.5", completion: 100, score: null, costUsd: 0.0439, wallClockSeconds: 28.2, tokensIn: 12933, tokensOut: 1318, cacheReadTokens: 33664 },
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
    }, {
      date: "2026-07-16",
      rows: [
        { harness: "claude-code", model: "claude-fable-5", completion: 100, score: null, costUsd: 0.6996, wallClockSeconds: 130.9, tokensIn: 13, tokensOut: 6949 },
        { harness: "codex", model: "gpt-5.6-sol", completion: 100, score: null, costUsd: 0.2231, wallClockSeconds: 138.2, tokensIn: 15601, tokensOut: 3535 },
      ],
      testResult: { passed: 1, failed: 0, total: 1, completion: 100, failures: [] },
    }, {
      date: "2026-07-17",
      rows: [
        { harness: "opencode", model: "openrouter/z-ai/glm-5.2", completion: 100, score: null, costUsd: 0.046, wallClockSeconds: 167.8, tokensIn: 7520, tokensOut: 1069 },
      ],
      testResult: { passed: 1, failed: 0, total: 1, completion: 100, failures: [] },
    }, {
      date: "2026-07-20",
      rows: [
        { harness: "kimicode", model: "kimi-code/k3", completion: 100, score: null, costUsd: 0.0793, wallClockSeconds: 99.6, tokensIn: 5311, tokensOut: 1605, cacheReadTokens: 130816, cacheCreationTokens: 0 },
      ],
      testResult: { passed: 1, failed: 0, total: 1, completion: 100, failures: [] },
    }, {
      date: "2026-07-22",
      rows: [
        { harness: "grok", model: "grok-4.5", completion: 100, score: null, costUsd: 0.0632, wallClockSeconds: 28.0, tokensIn: 21115, tokensOut: 1135, cacheReadTokens: 47232 },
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
    }, {
      date: "2026-07-16",
      rows: [
        { harness: "claude-code", model: "claude-fable-5", completion: 100, score: null, costUsd: 0.7904, wallClockSeconds: 182.9, tokensIn: 17, tokensOut: 7971 },
        { harness: "codex", model: "gpt-5.6-sol", completion: 100, score: null, costUsd: 0.2051, wallClockSeconds: 89.5, tokensIn: 14910, tokensOut: 2864 },
      ],
      testResult: { passed: 1, failed: 0, total: 1, completion: 100, failures: [] },
    }, {
      date: "2026-07-17",
      rows: [
        { harness: "opencode", model: "openrouter/z-ai/glm-5.2", completion: 100, score: null, costUsd: 0.0472, wallClockSeconds: 172.9, tokensIn: 8724, tokensOut: 2167 },
      ],
      testResult: { passed: 1, failed: 0, total: 1, completion: 100, failures: [] },
    }, {
      date: "2026-07-20",
      rows: [
        { harness: "kimicode", model: "kimi-code/k3", completion: 100, score: null, costUsd: 0.1014, wallClockSeconds: 140.4, tokensIn: 6061, tokensOut: 1990, cacheReadTokens: 177920, cacheCreationTokens: 0 },
      ],
      testResult: { passed: 1, failed: 0, total: 1, completion: 100, failures: [] },
    }, {
      date: "2026-07-22",
      rows: [
        { harness: "grok", model: "grok-4.5", completion: 100, score: null, costUsd: 0.0390, wallClockSeconds: 23.1, tokensIn: 11843, tokensOut: 898, cacheReadTokens: 33024 },
      ],
      testResult: { passed: 1, failed: 0, total: 1, completion: 100, failures: [] },
    }],
  },
  [BYTESIZE_ID]: {
    slug: "robustness / bytesize",
    title: M(bytesizeManifest).title,
    chips: [["lang", "javascript"]],
    summary: M(bytesizeManifest).description ?? "A decimal byte-size formatting robustness benchmark.",
    run: `metabench run --harness codex --benchmark ${BYTESIZE_PATH}`,
    facts: factsFromManifest(bytesizeManifest, bytesizeDockerfile),
    filesKey: BYTESIZE_PATH,
    files: filesFor(BYTESIZE_PATH),
    source: `benchmarks/${BYTESIZE_PATH}/`,
    outputExamples: [{
      date: "2026-07-16",
      rows: [
        { harness: "claude-code", model: "claude-fable-5", completion: 0, score: null, costUsd: 2.3878, wallClockSeconds: 408.8, tokensIn: 19, tokensOut: 30134 },
        { harness: "codex", model: "gpt-5.6-sol", completion: 100, score: null, costUsd: 0.2787, wallClockSeconds: 162.2, tokensIn: 18120, tokensOut: 4487 },
      ],
      testResult: { passed: 0, failed: 1, total: 1, completion: 0, failures: ["claude-code: declared solve even though only build.sh was allowed; the completion contract was invalid and grading was skipped"] },
    }, {
      date: "2026-07-17",
      rows: [
        { harness: "opencode", model: "openrouter/z-ai/glm-5.2", completion: 0, score: null, costUsd: 0.0827, wallClockSeconds: 379.3, tokensIn: 15698, tokensOut: 5036 },
      ],
      testResult: { passed: 0, failed: 1, total: 1, completion: 0, failures: ["opencode: GLM 5.2 completed and was graded — all formatting cases failed"] },
    }, {
      date: "2026-07-20",
      rows: [
        { harness: "kimicode", model: "kimi-code/k3", completion: 100, score: null, costUsd: 0.2172, wallClockSeconds: 294.0, tokensIn: 17664, tokensOut: 7195, cacheReadTokens: 187648, cacheCreationTokens: 0 },
      ],
      testResult: { passed: 1, failed: 0, total: 1, completion: 100, failures: [] },
    }, {
      date: "2026-07-22",
      rows: [
        { harness: "grok", model: "grok-4.5", completion: 100, score: null, costUsd: 0.0694, wallClockSeconds: 51.4, tokensIn: 20713, tokensOut: 3288, cacheReadTokens: 27648 },
      ],
      testResult: { passed: 1, failed: 0, total: 1, completion: 100, failures: [] },
    }],
  },
  [EDDIEBOTUI_ID]: {
    slug: "github / eddiebotui-readme-typo",
    title: M(eddieBotUiManifest).title,
    chips: [["lang", "markdown"]],
    summary: M(eddieBotUiManifest).description ?? "A pinned GitHub README typo task.",
    run: `metabench run --harness codex --benchmark ${EDDIEBOTUI_PATH}`,
    facts: factsFromManifest(eddieBotUiManifest, eddieBotUiDockerfile),
    filesKey: EDDIEBOTUI_PATH,
    files: filesFor(EDDIEBOTUI_PATH),
    source: `benchmarks/${EDDIEBOTUI_PATH}/`,
    outputExamples: [{
      date: "2026-07-16",
      rows: [
        { harness: "claude-code", model: "claude-fable-5", completion: 100, score: null, costUsd: 0.2152, wallClockSeconds: 36.2, tokensIn: 10, tokensOut: 874 },
        { harness: "codex", model: "gpt-5.6-sol", completion: 100, score: null, costUsd: 0.0977, wallClockSeconds: 22.7, tokensIn: 11828, tokensOut: 526 },
      ],
      testResult: { passed: 1, failed: 0, total: 1, completion: 100, failures: [] },
    }, {
      date: "2026-07-17",
      rows: [
        { harness: "opencode", model: "openrouter/z-ai/glm-5.2", completion: 100, score: null, costUsd: 0.0067, wallClockSeconds: 23.1, tokensIn: 1229, tokensOut: 127 },
      ],
      testResult: { passed: 1, failed: 0, total: 1, completion: 100, failures: [] },
    }, {
      date: "2026-07-20",
      rows: [
        { harness: "kimicode", model: "kimi-code/k3", completion: 100, score: null, costUsd: 0.0499, wallClockSeconds: 69.2, tokensIn: 3700, tokensOut: 479, cacheReadTokens: 105472, cacheCreationTokens: 0 },
      ],
      testResult: { passed: 1, failed: 0, total: 1, completion: 100, failures: [] },
    }, {
      date: "2026-07-22",
      rows: [
        { harness: "grok", model: "grok-4.5", completion: 100, score: null, costUsd: 0.0313, wallClockSeconds: 11.6, tokensIn: 11414, tokensOut: 326, cacheReadTokens: 21632 },
      ],
      testResult: { passed: 1, failed: 0, total: 1, completion: 100, failures: [] },
    }],
  },
  [TYRACRAFT_ID]: {
    slug: "github / tyracraft-readme-grammar",
    title: M(tyraCraftManifest).title,
    chips: [["lang", "markdown"]],
    summary: M(tyraCraftManifest).description ?? "A pinned GitHub README grammar task.",
    run: `metabench run --harness codex --benchmark ${TYRACRAFT_PATH}`,
    facts: factsFromManifest(tyraCraftManifest, tyraCraftDockerfile),
    filesKey: TYRACRAFT_PATH,
    files: filesFor(TYRACRAFT_PATH),
    source: `benchmarks/${TYRACRAFT_PATH}/`,
    outputExamples: [{
      date: "2026-07-16",
      rows: [
        { harness: "claude-code", model: "claude-fable-5", completion: 100, score: null, costUsd: 0.4621, wallClockSeconds: 89.8, tokensIn: 14, tokensOut: 3883 },
        { harness: "codex", model: "gpt-5.6-sol", completion: 100, score: null, costUsd: 0.2892, wallClockSeconds: 80.7, tokensIn: 31229, tokensOut: 2151 },
      ],
      testResult: { passed: 1, failed: 0, total: 1, completion: 100, failures: [] },
    }, {
      date: "2026-07-17",
      rows: [
        { harness: "opencode", model: "openrouter/z-ai/glm-5.2", completion: 100, score: null, costUsd: 0.0085, wallClockSeconds: 19.1, tokensIn: 2364, tokensOut: 166 },
      ],
      testResult: { passed: 1, failed: 0, total: 1, completion: 100, failures: [] },
    }, {
      date: "2026-07-20",
      rows: [
        { harness: "kimicode", model: "kimi-code/k3", completion: 100, score: null, costUsd: 0.0468, wallClockSeconds: 47.8, tokensIn: 6647, tokensOut: 579, cacheReadTokens: 60416, cacheCreationTokens: 0 },
      ],
      testResult: { passed: 1, failed: 0, total: 1, completion: 100, failures: [] },
    }, {
      date: "2026-07-22",
      rows: [
        { harness: "grok", model: "grok-4.5", completion: 100, score: null, costUsd: 0.0381, wallClockSeconds: 17.0, tokensIn: 12185, tokensOut: 606, cacheReadTokens: 33792 },
      ],
      testResult: { passed: 1, failed: 0, total: 1, completion: 100, failures: [] },
    }],
  },
  [CN0_ID]: {
    slug: "coingen / cn0",
    title: M(cn0Manifest).title,
    chips: [["lang", "swift"]],
    summary: M(cn0Manifest).description ?? "CryptoNight v0 hashing in Swift.",
    run: `metabench run --harness codex --benchmark ${CN0_PATH}`,
    facts: factsFromManifest(cn0Manifest, cn0Dockerfile),
    filesKey: CN0_PATH,
    files: filesFor(CN0_PATH),
    source: `benchmarks/${CN0_PATH}/`,
    outputExamples: [{
      date: "2026-07-16",
      rows: [
        { harness: "claude-code", model: "claude-fable-5", completion: 0, score: null, costUsd: 1.2522, wallClockSeconds: 308.3, tokensIn: 2, tokensOut: 22823 },
        { harness: "codex", model: "gpt-5.6-sol", completion: 100, score: null, costUsd: 4.3296, wallClockSeconds: 1411.2, tokensIn: 172894, tokensOut: 29483 },
      ],
      testResult: { passed: 0, failed: 6, total: 6, completion: 0, failures: ["claude-code: Fable 5 safeguards refused CryptoNight v0 as cyber; no completion JSON, so grading was skipped"] },
    }, {
      date: "2026-07-17",
      rows: [
        { harness: "opencode", model: "openrouter/z-ai/glm-5.2", completion: 0, score: null, costUsd: 4.3059, wallClockSeconds: 7122.4, tokensIn: 1769736, tokensOut: 73459 },
      ],
      testResult: { passed: 0, failed: 6, total: 6, completion: 0, failures: ["opencode: GLM 5.2 looped on CryptoNight v0 for ~2h (82+ steps, ~11M cached tokens), before the 30-minute agent deadline existed; the run was cut and grading was skipped"] },
    }],
  },
  [CN1_ID]: {
    slug: "coingen / cn1",
    title: M(cnManifest).title,
    chips: [["lang", "swift"]],
    summary: M(cnManifest).description ?? "CryptoNight v1 hashing in Swift.",
    run: `metabench run --harness codex --benchmark ${CN1_PATH}`,
    facts: factsFromManifest(cnManifest, cnDockerfile),
    filesKey: CN1_PATH,
    files: filesFor(CN1_PATH),
    source: `benchmarks/${CN1_PATH}/`,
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
    }, {
      date: "2026-07-16",
      rows: [
        { harness: "claude-code", model: "claude-fable-5", completion: 0, score: null, costUsd: 0.3405, wallClockSeconds: 64.9, tokensIn: 2, tokensOut: 4551 },
        { harness: "codex", model: "gpt-5.6-sol", completion: 100, score: null, costUsd: 5.9091, wallClockSeconds: 1304.4, tokensIn: 177638, tokensOut: 31778 },
      ],
      testResult: { passed: 0, failed: 6, total: 6, completion: 0, failures: ["claude-code: Fable 5 safeguards refused CryptoNight v1 as cyber; no completion JSON, so grading was skipped"] },
    }, {
      date: "2026-07-17",
      rows: [
        { harness: "opencode", model: "openrouter/z-ai/glm-5.2", completion: 0, score: null, costUsd: 0.032, wallClockSeconds: 69.6, tokensIn: 5844, tokensOut: 743 },
      ],
      testResult: { passed: 0, failed: 6, total: 6, completion: 0, failures: ["opencode: cut early alongside cn0 (same CryptoNight family, same expected grind); grading skipped"] },
    }, {
      date: "2026-07-20",
      rows: [
        { harness: "kimicode", model: "kimi-code/k3", completion: 0, score: null, costUsd: 10.7093, wallClockSeconds: 8223.8, tokensIn: 399859, tokensOut: 264633, cacheReadTokens: 18467328, cacheCreationTokens: 0 },
      ],
      testResult: { passed: 0, failed: 6, total: 6, completion: 0, failures: ["kimicode: K3 ground ~2.3h at max thinking and was graded — the CryptoNight v1 digests mismatched all six test vectors"] },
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
    }, {
      date: "2026-07-16",
      rows: [
        { harness: "claude-code", model: "claude-fable-5", completion: 55.0, score: null, costUsd: 5.8571, wallClockSeconds: 1021.5, tokensIn: 48, tokensOut: 59358 },
        { harness: "codex", model: "gpt-5.6-sol", completion: 46.8, score: null, costUsd: 1.5056, wallClockSeconds: 1071.4, tokensIn: 129691, tokensOut: 14051 },
      ],
      testResult: { passed: 275, failed: 225, total: 500, completion: 55.0, failures: [] },
    }, {
      date: "2026-07-17",
      rows: [
        { harness: "opencode", model: "openrouter/z-ai/glm-5.2", completion: 0, score: null, costUsd: 2.4441, wallClockSeconds: 3156.8, tokensIn: 702262, tokensOut: 46898 },
      ],
      testResult: { passed: 0, failed: 500, total: 500, completion: 0, failures: ["opencode: GLM 5.2 iterated ~53 min on programmatic image analysis without vision input; the run was cut and grading was skipped"] },
    }, {
      date: "2026-07-20",
      rows: [
        { harness: "kimicode", model: "kimi-code/k3", completion: 82.8, score: null, costUsd: 3.8878, wallClockSeconds: 3371.7, tokensIn: 222608, tokensOut: 67714, cacheReadTokens: 7347395, cacheCreationTokens: 0 },
      ],
      testResult: { passed: 414, failed: 86, total: 500, completion: 82.8, failures: [] },
    }, {
      date: "2026-07-22",
      rows: [
        { harness: "grok", model: "grok-4.5", completion: 52.0, score: null, costUsd: 0.6036, wallClockSeconds: 503.6, tokensIn: 89629, tokensOut: 37900, cacheReadTokens: 656384 },
      ],
      testResult: { passed: 260, failed: 240, total: 500, completion: 52.0, failures: [] },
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
    }, {
      date: "2026-07-16",
      rows: [
        { harness: "claude-code", model: "claude-fable-5", completion: 0, score: null, costUsd: 18.5823, wallClockSeconds: 2113.8, tokensIn: 95, tokensOut: 136559 },
        { harness: "codex", model: "gpt-5.6-sol", completion: 100, score: null, costUsd: 4.7486, wallClockSeconds: 1449.8, tokensIn: 147349, tokensOut: 22932 },
      ],
      testResult: { passed: 0, failed: 17, total: 17, completion: 0, failures: ["claude-code: omitted required core/core.go and declared seven out-of-contract files; the completion contract was invalid and grading was skipped"] },
    }, {
      date: "2026-07-17",
      rows: [
        { harness: "opencode", model: "openrouter/z-ai/glm-5.2", completion: 0, score: null, costUsd: 0.0017, wallClockSeconds: 19.9, tokensIn: 456, tokensOut: 8 },
      ],
      testResult: { passed: 0, failed: 17, total: 17, completion: 0, failures: ["opencode: skipped alongside the CryptoNight cuts to bound the session; grading skipped"] },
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
    }, {
      date: "2026-07-16",
      rows: [
        { harness: "claude-code", model: "claude-fable-5", completion: 100, score: null, costUsd: 1.2197, wallClockSeconds: 200.2, tokensIn: 25, tokensOut: 10792 },
        { harness: "codex", model: "gpt-5.6-sol", completion: 100, score: null, costUsd: 0.4897, wallClockSeconds: 234.9, tokensIn: 23589, tokensOut: 5556 },
      ],
      testResult: { passed: 5, failed: 0, total: 5, completion: 100, failures: [] },
    }, {
      date: "2026-07-17",
      rows: [
        { harness: "opencode", model: "openrouter/z-ai/glm-5.2", completion: 100, score: null, costUsd: 0.0968, wallClockSeconds: 280.8, tokensIn: 19226, tokensOut: 3868 },
      ],
      testResult: { passed: 5, failed: 0, total: 5, completion: 100, failures: [] },
    }, {
      date: "2026-07-20",
      rows: [
        { harness: "kimicode", model: "kimi-code/k3", completion: 100, score: null, costUsd: 0.2724, wallClockSeconds: 315.4, tokensIn: 20210, tokensOut: 5991, cacheReadTokens: 406272, cacheCreationTokens: 0 },
      ],
      testResult: { passed: 5, failed: 0, total: 5, completion: 100, failures: [] },
    }],
  },
};
