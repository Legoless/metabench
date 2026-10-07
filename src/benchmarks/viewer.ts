import type { Dirent } from "node:fs";
import { opendir, readFile, stat } from "node:fs/promises";
import { dirname, extname, join, relative, sep } from "node:path";
import type { DiscoveredBenchmark } from "./discovery.js";
import { BenchmarkManifestSchema, type BenchmarkManifest } from "./manifest.js";
import { shouldIgnore } from "../runner/ignore.js";
import { isRemoteUrl, sanitizeGitSource } from "../runner/repo.js";

export interface BenchmarkViewerAsset {
  path: string;
  mediaType: string;
}

interface BenchmarkViewerFile {
  path: string;
  content: string | null;
  previewUrl?: string;
  note?: string;
}

interface BenchmarkViewerEntry {
  slug: string;
  title: string;
  description: string;
  language?: string;
  run?: string;
  facts: Array<[string, string]>;
  files: BenchmarkViewerFile[];
  source: string;
}

export interface BenchmarkViewer {
  html: string;
  assets: Map<string, BenchmarkViewerAsset>;
}

const TEXT_EXTENSIONS = new Set([
  ".c", ".cc", ".cfg", ".cpp", ".css", ".go", ".h", ".hpp", ".html", ".ini", ".js", ".jsx",
  ".json", ".md", ".mjs", ".cjs", ".py", ".rb", ".resolved", ".sh", ".swift", ".toml", ".ts",
  ".tsx", ".txt", ".yaml", ".yml",
]);
const TEXT_NAMES = new Set([".dockerignore", ".gitignore", "Dockerfile", "Makefile"]);
const IMAGE_TYPES = new Map([
  [".gif", "image/gif"],
  [".jpeg", "image/jpeg"],
  [".jpg", "image/jpeg"],
  [".png", "image/png"],
  [".webp", "image/webp"],
]);
const PDF_MEDIA_TYPE = "application/pdf";

export interface ViewerAssetResponsePlan {
  status: 200 | 206 | 416;
  headers: Record<string, string | number>;
  start?: number;
  end?: number;
}

// Chrome's PDF viewer loads by byte range and will not paint a chunked body that has no length.
export function planViewerAssetResponse(input: {
  range?: string;
  size: number;
  mediaType: string;
}): ViewerAssetResponsePlan {
  const headers: Record<string, string | number> = {
    "content-type": input.mediaType,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "accept-ranges": "bytes",
    "content-disposition": "inline",
  };
  const range = input.range?.trim();
  const single = range && !range.includes(",") ? /^bytes=(\d*)-(\d*)$/.exec(range) : null;
  if (!single) {
    headers["content-length"] = input.size;
    return { status: 200, headers };
  }
  const startText = single[1] ?? "";
  const endText = single[2] ?? "";
  const unsatisfiable = (): ViewerAssetResponsePlan => {
    headers["content-range"] = `bytes */${input.size}`;
    return { status: 416, headers };
  };
  if ((startText === "" && endText === "") || input.size <= 0) return unsatisfiable();
  let start: number;
  let end: number;
  if (startText === "") {
    const suffix = Number(endText);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return unsatisfiable();
    start = Math.max(0, input.size - suffix);
    end = input.size - 1;
  } else {
    start = Number(startText);
    end = endText === "" ? input.size - 1 : Number(endText);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return unsatisfiable();
    if (end >= input.size) end = input.size - 1;
  }
  if (start >= input.size || start > end) return unsatisfiable();
  headers["content-range"] = `bytes ${start}-${end}/${input.size}`;
  headers["content-length"] = end - start + 1;
  return { status: 206, headers, start, end };
}
const MAX_TEXT_BYTES = 1024 * 1024;
const MAX_TOTAL_TEXT_BYTES = 4 * 1024 * 1024;
const MAX_ENTRIES_PER_BENCHMARK = 1000;
const MAX_TOTAL_ENTRIES = 10_000;

interface ViewerBudget {
  textBytes: number;
  entries: number;
  truncated: boolean;
  truncationShown: boolean;
}

export async function buildBenchmarkViewer(
  benchmarks: readonly DiscoveredBenchmark[],
): Promise<BenchmarkViewer> {
  const assets = new Map<string, BenchmarkViewerAsset>();
  const budget: ViewerBudget = { textBytes: 0, entries: 0, truncated: false, truncationShown: false };
  const entries: BenchmarkViewerEntry[] = [];
  for (const benchmark of benchmarks) {
    entries.push(await loadViewerEntry(benchmark, assets, budget));
  }
  return { html: renderBenchmarkViewerHtml(entries), assets };
}

async function loadViewerEntry(
  benchmark: DiscoveredBenchmark,
  assets: Map<string, BenchmarkViewerAsset>,
  budget: ViewerBudget,
): Promise<BenchmarkViewerEntry> {
  const dir = dirname(benchmark.manifestPath);
  const manifest = await readViewerManifest(benchmark);
  const slug = `${benchmark.suite}/${benchmark.task}`;
  const run = /^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/.test(slug)
    ? `metabench run --harness codex --benchmark ${slug}`
    : undefined;
  const facts = await viewerFacts(manifest, dir);
  if (!run) facts.push(["run command", "rename suite/task to portable slug characters to enable copying"]);
  return {
    slug,
    title: manifest.title,
    description: manifest.description ?? "No description provided.",
    ...(manifest.language ? { language: manifest.language } : {}),
    ...(run ? { run } : {}),
    facts,
    files: await listViewerFiles(dir, assets, budget, safeManifestPreview(manifest)),
    source: `benchmarks/${slug}/`,
  };
}

async function readViewerManifest(benchmark: DiscoveredBenchmark): Promise<BenchmarkManifest> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(benchmark.manifestPath, "utf8"));
  } catch (err) {
    throw new Error(`Failed to parse JSON at ${benchmark.manifestPath}: ${(err as Error).message}`);
  }
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && !("suite" in parsed)) {
    (parsed as { suite?: string }).suite = benchmark.suite;
  }
  const result = BenchmarkManifestSchema.safeParse(parsed);
  if (!result.success) {
    const issues = result.error.issues
      .map((issue) => `  - ${issue.path.join(".") || "<root>"}: ${issue.message}`)
      .join("\n");
    throw new Error(`Invalid benchmark manifest at ${benchmark.manifestPath}:\n${issues}`);
  }
  return result.data;
}

async function viewerFacts(manifest: BenchmarkManifest, dir: string): Promise<Array<[string, string]>> {
  const facts: Array<[string, string]> = [];
  if (manifest.language) facts.push(["language", manifest.language]);
  const image = await dockerBaseImage(dir, manifest.docker?.dockerfile ?? "Dockerfile");
  if (image) facts.push(["image", image]);
  if (manifest.output.includeWorkspace) {
    facts.push(["agent produces", "full workspace"]);
  } else if (manifest.output.files.length > 0) {
    facts.push(["agent produces", manifest.output.files.join(" · ")]);
  }
  if (manifest.workspace.type === "git") {
    const source = isRemoteUrl(manifest.workspace.source)
      ? sanitizeGitSource(manifest.workspace.source)
      : "local git source";
    const ref = manifest.workspace.ref ? `@${manifest.workspace.ref.slice(0, 12)}` : "@default HEAD";
    facts.push(["workspace repo", `${source}${ref} · history=${manifest.workspace.history}`]);
  }
  facts.push(["network", manifest.network?.mode ?? "model-apis"]);
  return facts;
}

async function dockerBaseImage(dir: string, dockerfile: string): Promise<string | undefined> {
  try {
    return (await readFile(join(dir, dockerfile), "utf8")).match(/^FROM\s+(\S+)/m)?.[1];
  } catch {
    return undefined;
  }
}

async function listViewerFiles(
  root: string,
  assets: Map<string, BenchmarkViewerAsset>,
  budget: ViewerBudget,
  manifestPreview: string,
): Promise<BenchmarkViewerFile[]> {
  const files: BenchmarkViewerFile[] = [];
  let entriesSeen = 0;
  async function walk(dir: string): Promise<void> {
    if (budget.entries >= MAX_TOTAL_ENTRIES || entriesSeen >= MAX_ENTRIES_PER_BENCHMARK) {
      budget.truncated = true;
      return;
    }
    const entries: Dirent[] = [];
    for await (const entry of await opendir(dir)) {
      if (budget.entries >= MAX_TOTAL_ENTRIES || entriesSeen >= MAX_ENTRIES_PER_BENCHMARK) {
        budget.truncated = true;
        break;
      }
      budget.entries += 1;
      entriesSeen += 1;
      entries.push(entry);
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (shouldIgnore(entry.name) || (entry.name.startsWith(".") && !TEXT_NAMES.has(entry.name))) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
        continue;
      }
      if (!entry.isFile()) continue;
      const path = relative(root, full).split(sep).join("/");
      const extension = extname(entry.name).toLowerCase();
      const imageType = IMAGE_TYPES.get(extension);
      const mediaType = imageType ?? (extension === ".pdf" ? PDF_MEDIA_TYPE : undefined);
      if (mediaType) {
        const previewUrl = `/asset/${assets.size}`;
        assets.set(previewUrl, { path: full, mediaType });
        files.push({ path, content: null, previewUrl });
        continue;
      }
      if (!isTextFile(entry.name)) {
        files.push({ path, content: null, note: "binary file — preview unavailable." });
        continue;
      }
      if (path === "benchmark.json") {
        const size = Buffer.byteLength(manifestPreview);
        if (size > MAX_TEXT_BYTES || budget.textBytes + size > MAX_TOTAL_TEXT_BYTES) {
          files.push({ path, content: null, note: "viewer text preview budget of 4 MiB reached." });
          continue;
        }
        budget.textBytes += size;
        files.push({ path, content: manifestPreview });
        continue;
      }
      const size = (await stat(full)).size;
      if (size > MAX_TEXT_BYTES) {
        // ponytail: eager text previews are capped; add lazy file routes if large source files become common.
        files.push({ path, content: null, note: "text preview limited to files up to 1 MiB." });
        continue;
      }
      if (budget.textBytes + size > MAX_TOTAL_TEXT_BYTES) {
        // ponytail: one viewer eagerly embeds 4 MiB of text; add lazy routes if larger trees need full previews.
        files.push({ path, content: null, note: "viewer text preview budget of 4 MiB reached." });
        continue;
      }
      budget.textBytes += size;
      files.push({ path, content: await readFile(full, "utf8") });
    }
  }
  await walk(root);
  if (budget.truncated && !budget.truncationShown) {
    files.push({ path: "…", content: null, note: "file listing limit reached." });
    budget.truncationShown = true;
  }
  return files;
}

function isTextFile(name: string): boolean {
  return TEXT_NAMES.has(name) || TEXT_EXTENSIONS.has(extname(name).toLowerCase());
}

function safeManifestPreview(manifest: BenchmarkManifest): string {
  const safe = structuredClone(manifest);
  if (safe.workspace.type === "git" && isRemoteUrl(safe.workspace.source)) {
    safe.workspace.source = sanitizeGitSource(safe.workspace.source);
  }
  if (safe.prompt_source && isRemoteUrl(safe.prompt_source.url)) {
    safe.prompt_source.url = sanitizeGitSource(safe.prompt_source.url);
  }
  if (safe.docker?.build_args) {
    safe.docker.build_args = Object.fromEntries(
      Object.keys(safe.docker.build_args).map((key) => [key, "[REDACTED]"]),
    );
  }
  return `${JSON.stringify(safe, null, 2)}\n`;
}

function renderBenchmarkViewerHtml(entries: readonly BenchmarkViewerEntry[]): string {
  const data = JSON.stringify(entries).replace(/</g, "\\u003c");
  return String.raw`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Metabench benchmarks</title>
<style>
:root{--ink:#0a0b0d;--ink-2:#101316;--ink-3:#171b1f;--line:rgba(233,238,245,.09);--line-2:rgba(233,238,245,.18);--bone:#ecebe6;--bone-dim:#b7bbc0;--mute:#7c838b;--signal:#cdf24a;--signal-deep:#9bbd2f;--correct:#5fe3a1;--score:#5bc7ff;--serif:Georgia,serif;--sans:system-ui,sans-serif;--mono:ui-monospace,SFMono-Regular,Menlo,monospace}
html{color-scheme:dark}*{box-sizing:border-box;margin:0;padding:0;scrollbar-width:thin;scrollbar-color:rgba(183,187,192,.45) transparent}*::-webkit-scrollbar{width:10px;height:10px}*::-webkit-scrollbar-track{background:transparent}*::-webkit-scrollbar-thumb{background-color:rgba(183,187,192,.42);border:2px solid transparent;border-radius:999px;background-clip:padding-box}*::-webkit-scrollbar-thumb:hover{background-color:rgba(236,235,230,.7)}*::-webkit-scrollbar-corner{background:transparent}body{min-height:100vh;background:var(--ink);color:var(--bone);font-family:var(--sans);line-height:1.6}.wrap{width:min(1120px,calc(100% - 40px));margin:auto}header.page{padding:64px 0 34px;border-bottom:1px solid var(--line);margin-bottom:30px}.kicker{font: .72rem var(--mono);letter-spacing:.2em;text-transform:uppercase;color:var(--signal-deep)}h1{font:400 clamp(2.5rem,7vw,5rem)/1 var(--serif);margin-top:12px}h1 em{color:var(--signal);font-style:italic}.count{color:var(--mute);font: .72rem var(--mono);margin-top:16px}.benchlist{display:flex;flex-direction:column;gap:12px;padding-bottom:64px}.bench{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:14px 20px;align-items:center;width:100%;border:1px solid var(--line);border-radius:5px;background:var(--ink-2);padding:18px 22px;color:inherit;text-align:left;cursor:pointer;transition:.2s;font:inherit}.bench:hover{border-color:var(--line-2);transform:translateX(3px)}.bench:focus-visible,.frow.viewable:focus-visible{outline:2px solid var(--signal);outline-offset:3px}.bname{font:.96rem var(--mono);color:var(--bone)}.bdesc{color:var(--bone-dim);font-size:.9rem;margin-top:6px;max-width:74ch}.btag{font:.6rem var(--mono);letter-spacing:.1em;text-transform:uppercase;padding:.32em .6em;border-radius:2px;border:1px solid rgba(91,199,255,.3);color:var(--score);white-space:nowrap}.empty{padding:50px;border:1px dashed var(--line-2);color:var(--mute);text-align:center}
.bmodal-back{position:fixed;inset:0;z-index:10000;background:rgba(4,5,6,.74);backdrop-filter:blur(7px);display:flex;align-items:flex-start;justify-content:center;padding:4vh 18px;opacity:0;pointer-events:none;transition:opacity .2s}.bmodal-back.open{opacity:1;pointer-events:auto}.bmodal{width:min(1080px,calc(100vw - 36px));max-height:92vh;display:flex;flex-direction:column;background:linear-gradient(180deg,var(--ink-3),var(--ink-2));border:1px solid var(--line-2);border-radius:9px;box-shadow:0 50px 140px -30px #000;transform:translateY(16px);transition:transform .2s;overflow:hidden}.bmodal-back.open .bmodal{transform:none}.bmodal-head{display:flex;align-items:flex-start;gap:18px;justify-content:space-between;padding:24px 26px 20px;border-bottom:1px solid var(--line)}.hslug{font:.72rem var(--mono);color:var(--signal-deep);display:block;margin-bottom:8px}.htitle{font:400 clamp(1.5rem,3.6vw,2rem)/1.08 var(--serif)}.bmodal-x{flex:none;color:var(--bone-dim);border:1px solid var(--line-2);border-radius:4px;width:36px;height:36px;background:transparent;cursor:pointer}.bmodal-x:hover{color:var(--signal);border-color:var(--signal)}.bmodal-body{padding:24px 26px 32px;overflow:auto}.chiprow{display:flex;gap:8px;flex-wrap:wrap}.msec{margin-top:28px}.mlbl{font:.65rem var(--mono);letter-spacing:.2em;text-transform:uppercase;color:var(--mute);margin-bottom:13px}.mlbl:before{content:"";display:inline-block;width:6px;height:6px;border-radius:50%;background:var(--signal);margin-right:.6em}.summary{color:var(--bone-dim)}.cblock{position:relative;border:1px solid var(--line);border-radius:5px;background:var(--ink);overflow:hidden}.cblock pre{padding:16px 48px 16px 18px;overflow:auto;font:.79rem/1.7 var(--mono);color:var(--bone)}.copy{color:var(--bone-dim);background:var(--ink-2);border:1px solid var(--line-2);border-radius:4px;cursor:pointer}.cblock .copy{position:absolute;right:8px;top:8px;padding:5px 8px}.copy:hover{color:var(--signal);border-color:var(--signal)}.facts{display:grid;grid-template-columns:max-content 1fr;gap:1px;background:var(--line);border:1px solid var(--line);border-radius:5px;overflow:hidden}.fk,.fv{background:var(--ink-2);padding:11px 14px;font-family:var(--mono)}.fk{font-size:.61rem;letter-spacing:.13em;text-transform:uppercase;color:var(--mute)}.fv{font-size:.78rem;color:var(--bone);word-break:break-word}.source{font:.66rem var(--mono);color:var(--mute);margin-top:26px}
.fbrowser{display:grid;grid-template-columns:248px 1fr;border:1px solid var(--line);border-radius:6px;overflow:hidden;background:var(--ink)}.ftree{border-right:1px solid var(--line);background:var(--ink-2);padding:9px 7px;font:.73rem var(--mono);overflow:auto;max-height:600px}.frow{display:flex;align-items:center;gap:7px;padding:3px 7px;border-radius:3px;white-space:nowrap;line-height:1.55;color:var(--bone-dim)}.frow.dir{color:var(--mute)}.frow.viewable{cursor:pointer}.frow.viewable:hover{background:rgba(205,242,74,.07);color:var(--bone)}.frow.sel{background:rgba(205,242,74,.12);color:var(--signal)}.ficon{opacity:.55;width:1em;text-align:center}.fn{overflow:hidden;text-overflow:ellipsis}.frole{margin-left:auto;font-size:.52rem;letter-spacing:.1em;text-transform:uppercase;color:var(--mute);border:1px solid var(--line-2);padding:.18em .42em}.fview{min-width:0;max-height:600px;overflow:auto}.fview:has(#file-pdf:not([hidden])){display:flex;flex-direction:column;height:600px;overflow:hidden}.fview:has(#file-pdf:not([hidden])) .fhead{flex:none}.fhead{position:sticky;top:0;z-index:1;display:flex;justify-content:space-between;align-items:center;gap:10px;padding:9px 14px;border-bottom:1px solid var(--line);background:var(--ink-3);font:.72rem var(--mono)}.fhead .copy{padding:4px 7px}.flang{color:var(--mute)}.fcode{margin:0;padding:14px 16px;font:.75rem/1.65 var(--mono);color:var(--bone);white-space:pre-wrap;overflow-wrap:anywhere}.md{color:var(--bone-dim);font-size:.9rem;line-height:1.62}.fmd{padding:8px 18px 16px}.md h1,.md h2,.md h3,.md h4{font-family:var(--sans);color:var(--bone);line-height:1.2;font-weight:600}.md h1{font-size:1.32rem;margin:20px 0 10px}.md h2{font-size:1.1rem;margin:24px 0 9px;padding-top:15px;border-top:1px solid var(--line)}.md h3{font-size:.98rem;margin:18px 0 7px}.md h4{font-size:.9rem;margin:14px 0 6px}.md p{margin:9px 0}.md a{color:var(--score);text-decoration:underline;text-underline-offset:2px}.md a:hover{color:var(--signal)}.md strong{color:var(--bone)}.md ul,.md ol{margin:8px 0 8px 1.2em;padding:0}.md li{margin:4px 0}.md li::marker{color:var(--signal-deep)}.md li.task{list-style:none}.md li.task input{margin-right:.5em}.md code{font-family:var(--mono);font-size:.84em;color:var(--signal);background:rgba(205,242,74,.08);padding:.06em .4em;border-radius:3px}.md pre{background:var(--ink-2);border:1px solid var(--line);border-radius:5px;padding:14px 16px;overflow-x:auto;margin:12px 0}.md pre code{display:block;color:var(--bone);background:none;padding:0;font-size:.8rem;line-height:1.6;white-space:pre}.md blockquote{border-left:2px solid var(--line-2);margin:12px 0;padding:2px 0 2px 14px;color:var(--mute)}.md hr{border:0;border-top:1px solid var(--line);margin:18px 0}.md table{width:100%;border-collapse:collapse;margin:12px 0;font: .76rem var(--mono);display:block;overflow-x:auto}.md th,.md td{border:1px solid var(--line);padding:7px 10px;text-align:left;vertical-align:top}.md th{background:var(--ink-2);color:var(--bone)}.fimage{display:flex;align-items:center;justify-content:center;min-height:320px;padding:18px}.fcode[hidden],.fmd[hidden],.fimage[hidden],.fpdf[hidden],.fnote[hidden]{display:none !important}.fimage img{display:block;max-width:100%;max-height:70vh;object-fit:contain;border:1px solid var(--line)}.fpdf{position:relative;flex:1;min-height:0;background:#525659}.fpdf iframe{position:absolute;inset:0;display:block;width:100%;height:100%;border:0;background:#525659}.fnote{padding:22px 16px;font:.78rem var(--mono);color:var(--mute)}
@media(max-width:680px){.bench{grid-template-columns:1fr}.fbrowser{grid-template-columns:1fr}.ftree{border-right:0;border-bottom:1px solid var(--line);max-height:30vh}.fview:has(#file-pdf:not([hidden])){height:70vh}.facts{grid-template-columns:1fr}.wrap{width:min(100% - 24px,1120px)}}
</style>
</head>
<body>
<header class="page"><div class="wrap"><span class="kicker">// available locally</span><h1>Benchmark <em>browser</em></h1><p class="count" id="count"></p></div></header>
<main class="wrap"><div class="benchlist" id="benchmarks"></div><div class="empty" id="empty" hidden>No benchmarks found.</div></main>
<div class="bmodal-back" id="modal" aria-hidden="true">
  <div class="bmodal" role="dialog" aria-modal="true" aria-labelledby="modal-title">
    <div class="bmodal-head"><div><span class="hslug" id="modal-slug"></span><div class="htitle" id="modal-title"></div></div><button class="bmodal-x" id="close" type="button" aria-label="Close detail">✕</button></div>
    <div class="bmodal-body">
      <div class="chiprow" id="chips"></div>
      <section class="msec"><div class="mlbl">what it tests</div><p class="summary" id="summary"></p></section>
      <section class="msec" id="run-section"><div class="mlbl">how to run</div><div class="cblock"><button class="copy" id="copy-run" type="button">copy</button><pre id="run"></pre></div></section>
      <section class="msec" id="facts-section"><div class="mlbl">at a glance · derived from benchmark.json</div><div class="facts" id="facts"></div></section>
      <section class="msec" id="files-section"><div class="mlbl" id="files-label"></div><div class="fbrowser"><div class="ftree" id="file-tree" role="tree" aria-label="file browser"></div><div class="fview"><div class="fhead"><span><span id="file-path"></span><span class="flang" id="file-lang"></span></span><button class="copy" id="copy-file" type="button">copy</button></div><pre class="fcode" id="file-content"></pre><div class="md fmd" id="file-markdown" hidden></div><div class="fimage" id="file-image" hidden><img id="file-image-src" alt=""></div><div class="fpdf" id="file-pdf" hidden><iframe id="file-pdf-src" title="PDF preview"></iframe></div><div class="fnote" id="file-note" hidden></div></div></div></section>
      <p class="source">source · <b id="source"></b></p>
    </div>
  </div>
</div>
<script id="benchmark-data" type="application/json">${data}</script>
<script>
const benchmarks=JSON.parse(document.getElementById('benchmark-data').textContent);
const bySlug=new Map(benchmarks.map(function(benchmark){return [benchmark.slug,benchmark]}));
const list=document.getElementById('benchmarks');
const modal=document.getElementById('modal');
let currentBenchmark=null;
let currentFile=null;
let returnFocus=null;
function node(tag,className,text){const value=document.createElement(tag);if(className)value.className=className;if(text!==undefined)value.textContent=text;return value}
function copy(text,button){navigator.clipboard&&navigator.clipboard.writeText(text).then(function(){button.textContent='copied';setTimeout(function(){button.textContent='copy'},1000)})}
function fileRole(path,isDir){const name=path.split('/').pop();if(isDir)return {workspace:'agent input',judge:'judge'}[name];return {'benchmark.json':'manifest','prompt.md':'task','Dockerfile':'image'}[name]}
function language(path){const name=path.split('/').pop();if(name==='Dockerfile')return 'dockerfile';if(name==='Makefile')return 'makefile';const ext=name.includes('.')?name.split('.').pop():'';return ({md:'markdown',js:'javascript',cjs:'javascript',mjs:'javascript',ts:'typescript',tsx:'tsx',py:'python',rb:'ruby',sh:'shell',yml:'yaml',yaml:'yaml',resolved:'json'}[ext]||ext||'text')}
const TICK=String.fromCharCode(96);
function safeLink(raw){if(!/^(https?:|mailto:|irc:|ircs:|xmpp:)/i.test(raw))return null;try{return new URL(raw,location.href).href}catch{return null}}
function appendInline(parent,text){
  while(text){
    const marked=text.match(/\[[^\]\n]+\]\([^\)\n]+\)|\*\*[^*\n]+\*\*|__[^_\n]+__|~~[^~\n]+~~|\*[^*\n]+\*|_[^_\n]+_|https?:\/\/[^\s<]+/);
    const codeStart=text.indexOf(TICK);
    const codeEnd=codeStart<0?-1:text.indexOf(TICK,codeStart+1);
    const markStart=marked?marked.index:-1;
    if(codeEnd>=0&&(markStart<0||codeStart<markStart)){parent.append(document.createTextNode(text.slice(0,codeStart)),node('code','',text.slice(codeStart+1,codeEnd)));text=text.slice(codeEnd+1);continue}
    if(!marked){parent.append(document.createTextNode(text));break}
    parent.append(document.createTextNode(text.slice(0,markStart)));
    const token=marked[0];
    if(token[0]==='['){
      const split=token.indexOf('](');const label=token.slice(1,split);const href=safeLink(token.slice(split+2,-1));
      if(href){const link=node('a');link.href=href;link.target='_blank';link.rel='noopener noreferrer';appendInline(link,label);parent.append(link)}else appendInline(parent,label);
    }else if(/^https?:\/\//.test(token)){
      const href=safeLink(token);if(href){const link=node('a','',token);link.href=href;link.target='_blank';link.rel='noopener noreferrer';parent.append(link)}else parent.append(document.createTextNode(token));
    }else{
      const strong=token.startsWith('**')||token.startsWith('__');const tag=strong?'strong':token.startsWith('~~')?'del':'em';const edge=strong||tag==='del'?2:1;const value=node(tag);appendInline(value,token.slice(edge,-edge));parent.append(value);
    }
    text=text.slice(markStart+token.length);
  }
}
function tableCells(line){let value=line.trim();if(value.startsWith('|'))value=value.slice(1);if(value.endsWith('|'))value=value.slice(0,-1);return value.split('|').map(function(cell){return cell.trim()})}
function tableDivider(line){const cells=tableCells(line);return cells.length>0&&cells.every(function(cell){return /^:?-{3,}:?$/.test(cell)})}
function listItem(line){return line.match(/^(\s*)([-+*]|\d+[.)])\s+(.+)$/)}
function renderList(target,lines,start,depth){
  const first=listItem(lines[start]);const base=first[1].length;const ordered=/^\d/.test(first[2]);const list=node(ordered?'ol':'ul');let index=start;
  while(index<lines.length){
    const item=listItem(lines[index]);if(!item||item[1].length!==base||/^\d/.test(item[2])!==ordered)break;
    const body=[item[3]];index+=1;
    while(index<lines.length){
      const next=listItem(lines[index]);if(next&&next[1].length===base)break;
      if(!lines[index].trim()||(!next&&lines[index].search(/\S/)<=base))break;
      body.push(lines[index].slice(Math.min(lines[index].length,base+2)));index+=1;
    }
    const task=body[0].match(/^\[([ xX])\]\s+(.*)$/);if(task)body[0]=task[2];
    const itemNode=node('li',task?'task':'');renderMarkdown(itemNode,body.join('\n'),depth+1);
    if(task){const checkbox=node('input');checkbox.type='checkbox';checkbox.disabled=true;checkbox.checked=task[1].toLowerCase()==='x';itemNode.prepend(checkbox)}
    list.append(itemNode);
  }
  target.append(list);return index;
}
function blockStart(lines,index){
  const line=lines[index]||'';const trimmed=line.trimStart();return !line.trim()||/^ {0,3}#{1,6}\s/.test(line)||trimmed.startsWith(TICK.repeat(3))||trimmed.startsWith('~~~')||/^ {0,3}>/.test(line)||listItem(line)||/^ {0,3}((\*[ \t]*){3,}|(-[ \t]*){3,}|(_[ \t]*){3,})$/.test(line)||(line.includes('|')&&tableDivider(lines[index+1]||''));
}
// ponytail: this prompt-Markdown subset caps nesting at 32; use packaged CommonMark if exact parity becomes necessary.
function renderMarkdown(target,source,depth){
  depth=depth||0;target.replaceChildren();if(depth>32){target.append(node('p','',source));return}const lines=source.replace(/\r\n?/g,'\n').split('\n');let index=0;
  while(index<lines.length){
    const line=lines[index];if(!line.trim()){index+=1;continue}
    const trimmed=line.trimStart();const fenceChar=trimmed[0];
    if((fenceChar===TICK||fenceChar==='~')&&trimmed.startsWith(fenceChar.repeat(3))){
      let size=0;while(trimmed[size]===fenceChar)size+=1;const fence=fenceChar.repeat(size);const code=[];index+=1;
      while(index<lines.length&&!lines[index].trimStart().startsWith(fence)){code.push(lines[index]);index+=1}
      if(index<lines.length)index+=1;const pre=node('pre');pre.append(node('code','',code.join('\n')));target.append(pre);continue;
    }
    const heading=line.match(/^ {0,3}(#{1,6})\s+(.+?)\s*#*\s*$/);if(heading){const value=node('h'+heading[1].length);appendInline(value,heading[2]);target.append(value);index+=1;continue}
    if(/^ {0,3}((\*[ \t]*){3,}|(-[ \t]*){3,}|(_[ \t]*){3,})$/.test(line)){target.append(node('hr'));index+=1;continue}
    if(/^ {0,3}>/.test(line)){const quote=[];while(index<lines.length&&/^ {0,3}>/.test(lines[index])){quote.push(lines[index].replace(/^ {0,3}> ?/,''));index+=1}const block=node('blockquote');renderMarkdown(block,quote.join('\n'),depth+1);target.append(block);continue}
    if(listItem(line)){index=renderList(target,lines,index,depth);continue}
    if(line.includes('|')&&tableDivider(lines[index+1]||'')){
      const table=node('table');const head=node('thead');const headRow=node('tr');tableCells(line).forEach(function(cell){const value=node('th');appendInline(value,cell);headRow.append(value)});head.append(headRow);table.append(head);index+=2;const body=node('tbody');
      while(index<lines.length&&lines[index].trim()&&lines[index].includes('|')){const row=node('tr');tableCells(lines[index]).forEach(function(cell){const value=node('td');appendInline(value,cell);row.append(value)});body.append(row);index+=1}
      table.append(body);target.append(table);continue;
    }
    const paragraph=[line.trim()];index+=1;while(index<lines.length&&!blockStart(lines,index)){paragraph.push(lines[index].trim());index+=1}const value=node('p');appendInline(value,paragraph.join(' '));target.append(value);
  }
}
function rowsFor(files){const rows=[];const seen=new Set();files.forEach(function(file){const parts=file.path.split('/');for(let i=0;i<parts.length-1;i++){const path=parts.slice(0,i+1).join('/');if(!seen.has(path)){seen.add(path);rows.push({dir:true,name:parts[i],path:path,depth:i})}}rows.push({dir:false,name:parts[parts.length-1],path:file.path,depth:parts.length-1,file:file})});return rows}
function selectFile(file,row){currentFile=file;document.querySelectorAll('.frow.file').forEach(function(item){item.classList.toggle('sel',item===row)});document.getElementById('file-path').textContent=file.path;document.getElementById('file-lang').textContent=' · '+language(file.path);const content=document.getElementById('file-content');const markdown=document.getElementById('file-markdown');const image=document.getElementById('file-image');const pdf=document.getElementById('file-pdf');const frame=document.getElementById('file-pdf-src');const note=document.getElementById('file-note');content.hidden=true;markdown.hidden=true;image.hidden=true;pdf.hidden=true;note.hidden=true;frame.removeAttribute('src');if(file.previewUrl&&language(file.path)==='pdf'){frame.src=file.previewUrl;pdf.hidden=false}else if(file.previewUrl){const img=document.getElementById('file-image-src');img.src=file.previewUrl;img.alt=file.path;image.hidden=false}else if(file.content!==null&&language(file.path)==='markdown'){renderMarkdown(markdown,file.content);markdown.hidden=false}else if(file.content!==null){content.textContent=file.content;content.hidden=false}else{note.textContent=file.note||'binary file — preview unavailable.';note.hidden=false}document.getElementById('copy-file').hidden=file.content===null}
function renderFiles(benchmark){const tree=document.getElementById('file-tree');tree.replaceChildren();currentFile=null;rowsFor(benchmark.files).forEach(function(item){const row=node('div','frow '+(item.dir?'dir':'file viewable'));row.style.paddingLeft=(6+item.depth*14)+'px';row.append(node('span','ficon',item.dir?'▸':'·'),node('span','fn',item.name+(item.dir?'/':'')));const role=fileRole(item.path,item.dir);if(role)row.append(node('span','frole',role));if(!item.dir){row.tabIndex=0;row.setAttribute('role','button');const choose=function(){selectFile(item.file,row)};row.addEventListener('click',choose);row.addEventListener('keydown',function(event){if(event.key==='Enter'||event.key===' '){event.preventDefault();choose()}})}tree.append(row)});const first=benchmark.files.find(function(file){return file.path==='benchmark.json'})||benchmark.files.find(function(file){return file.content!==null||file.previewUrl});if(first){const row=Array.from(tree.querySelectorAll('.frow.file')).find(function(item){return item.querySelector('.fn').textContent===first.path.split('/').pop()});if(row)selectFile(first,row)}document.getElementById('files-section').hidden=benchmark.files.length===0;document.getElementById('files-label').textContent='files · '+benchmark.source+' · live'}
function openBenchmark(benchmark){currentBenchmark=benchmark;returnFocus=document.activeElement;document.getElementById('modal-slug').textContent=benchmark.slug.replace('/',' / ');document.getElementById('modal-title').textContent=benchmark.title;document.getElementById('summary').textContent=benchmark.description;document.getElementById('run').textContent=benchmark.run||'';document.getElementById('run-section').hidden=!benchmark.run;document.getElementById('source').textContent=benchmark.source;const chips=document.getElementById('chips');chips.replaceChildren();if(benchmark.language)chips.append(node('span','btag',benchmark.language));const facts=document.getElementById('facts');facts.replaceChildren();benchmark.facts.forEach(function(fact){facts.append(node('div','fk',fact[0]),node('div','fv',fact[1]))});document.getElementById('facts-section').hidden=benchmark.facts.length===0;renderFiles(benchmark);modal.classList.add('open');modal.setAttribute('aria-hidden','false');document.body.style.overflow='hidden';document.getElementById('close').focus()}
function closeModal(){currentBenchmark=null;currentFile=null;modal.classList.remove('open');modal.setAttribute('aria-hidden','true');document.body.style.overflow='';if(returnFocus&&returnFocus.focus)returnFocus.focus()}
function route(){const slug=new URLSearchParams(location.hash.slice(1)).get('benchmark');const benchmark=slug&&bySlug.get(slug);if(benchmark)openBenchmark(benchmark);else closeModal()}
benchmarks.forEach(function(benchmark){const card=node('button','bench');card.type='button';const main=node('div');main.append(node('div','bname',benchmark.slug),node('div','bdesc',benchmark.description));card.append(main);if(benchmark.language)card.append(node('span','btag',benchmark.language));card.addEventListener('click',function(){if(location.hash==='#benchmark='+encodeURIComponent(benchmark.slug))openBenchmark(benchmark);else location.hash='benchmark='+encodeURIComponent(benchmark.slug)});list.append(card)});
document.getElementById('count').textContent=benchmarks.length+' benchmark'+(benchmarks.length===1?'':'s')+' discovered';
document.getElementById('empty').hidden=benchmarks.length!==0;
document.getElementById('close').addEventListener('click',function(){history.replaceState(null,'',location.pathname+location.search);closeModal()});
modal.addEventListener('click',function(event){if(event.target===modal){history.replaceState(null,'',location.pathname+location.search);closeModal()}});
document.addEventListener('keydown',function(event){if(event.key==='Escape'&&currentBenchmark){history.replaceState(null,'',location.pathname+location.search);closeModal()}});
document.getElementById('copy-run').addEventListener('click',function(event){if(currentBenchmark&&currentBenchmark.run)copy(currentBenchmark.run,event.currentTarget)});
document.getElementById('copy-file').addEventListener('click',function(event){if(currentFile&&currentFile.content!==null)copy(currentFile.content,event.currentTarget)});
addEventListener('hashchange',route);addEventListener('popstate',route);route();
</script>
</body>
</html>`;
}
