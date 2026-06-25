import { readFile, readdir, writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { RunSummary, StatBlock } from "./aggregate.js";

export interface ReportEntry {
  suite: string;
  task: string;
  harness: string;
  model: string;
  summary: RunSummary;
  source: string;
}

export interface ReportChartPoint {
  suite: string;
  task: string;
  harness: string;
  model: string;
  cost_usd: number;
  completion: number;
  score?: number;
  score_label?: string;
  source: string;
}

export interface Report {
  schema: "metabench/report/v1";
  generated_at: string;
  entries: ReportEntry[];
  charts: {
    cost_vs_completion: ReportChartPoint[];
    cost_vs_score: ReportChartPoint[];
  };
}

export interface WriteReportOptions {
  html?: string;
}

export async function loadSummaries(roots: string[]): Promise<ReportEntry[]> {
  const out: ReportEntry[] = [];
  for (const root of roots) {
    await collect(root, out);
  }
  return out;
}

export async function loadReportSources(roots: string[]): Promise<ReportEntry[]> {
  const out: ReportEntry[] = [];
  for (const root of roots) {
    if (root.endsWith("report.json")) {
      try {
        const raw = await readFile(root, "utf8");
        const report = JSON.parse(raw) as Report;
        if (report.schema === "metabench/report/v1" && Array.isArray(report.entries)) {
          out.push(...report.entries);
        }
      } catch {
        // skip malformed report inputs, matching loadSummaries' tolerant walk
      }
      continue;
    }
    await collect(root, out);
  }
  return out;
}

async function collect(root: string, out: ReportEntry[]): Promise<void> {
  // If `root` itself is a summary.json, load it directly. This must run before
  // the readdir: readdir on a file throws ENOTDIR, which used to swallow
  // direct-file arguments entirely.
  if (root.endsWith("summary.json")) {
    try {
      await pushSummary(root, out);
    } catch {
      // skip malformed
    }
    return;
  }
  let entries: import("node:fs").Dirent[];
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = join(root, entry.name);
    if (entry.isDirectory()) {
      await collect(full, out);
    } else if (entry.isFile() && entry.name === "summary.json") {
      try {
        await pushSummary(full, out);
      } catch {
        // skip malformed
      }
    }
  }
}

async function pushSummary(path: string, out: ReportEntry[]): Promise<void> {
  const raw = await readFile(path, "utf8");
  const summary = JSON.parse(raw) as RunSummary;
  if (summary.schema !== "metabench/summary/v1") return;
  out.push({
    suite: summary.benchmark.suite,
    task: summary.benchmark.task,
    harness: summary.harness.name,
    model: summary.harness.model ?? "<unknown>",
    summary,
    source: path,
  });
}

export function buildReport(entries: ReportEntry[]): Report {
  const points = entries.map(chartPoint);
  return {
    schema: "metabench/report/v1",
    generated_at: new Date().toISOString(),
    entries,
    charts: {
      cost_vs_completion: points,
      cost_vs_score: points.filter((p) => typeof p.score === "number"),
    },
  };
}

export function renderMarkdown(report: Report): string {
  if (report.entries.length === 0) {
    return "# metabench report\n\nNo summaries found.\n";
  }

  const tasks = new Map<string, ReportEntry[]>();
  for (const e of report.entries) {
    const key = `${e.suite}/${e.task}`;
    const list = tasks.get(key) ?? [];
    list.push(e);
    tasks.set(key, list);
  }

  let md = `# metabench report\n\nGenerated: ${report.generated_at}\n\n`;
  md += `${report.entries.length} summaries across ${tasks.size} task(s).\n\n`;
  md += renderChartTables(report);

  for (const [task, list] of [...tasks.entries()].sort()) {
    md += `## ${task}\n\n`;
    const warnings = comparabilityWarnings(list);
    if (warnings.length > 0) {
      md += `> ⚠ **Comparability:** ${warnings.join("; ")}.\n\n`;
    }
    md += "| Harness · Model | Repeats | Completion (%) | Score | Cost ($) | Wall (s) |\n";
    md += "|---|---:|---:|---:|---:|---:|\n";
    const rows = [...list].sort((a, b) => `${a.harness}/${a.model}`.localeCompare(`${b.harness}/${b.model}`));
    for (const e of rows) {
      const s = e.summary;
      const completion = s.correctness.completion;
      const score = s.correctness.score;
      // Prefer the independently-computed cost (comparable across harnesses);
      // fall back to the harness-reported figure when no model was priced.
      const cost = preferredCost(s);
      const wall = s.run_cost.wall_clock_seconds;
      md += `| ${e.harness} · ${e.model} | ${s.repeats} | ${fmt(completion, 1)} | ${fmt(score)} | ${fmt(cost, 4)} | ${fmt(wall, 1)} |\n`;
    }
    md += "\n";
  }
  return md;
}

/**
 * Returns a self-contained static HTML viewer that loads one or more
 * `report.json` files at view time (via fetch, file picker, or drag-drop) and
 * renders them client-side. No data is baked in — the viewer reads JSON at
 * view time, not generation time.
 *
 * Loading sources (in priority order):
 *  1. URL query param `?src=path.json` (repeatable for multiple reports)
 *  2. Auto-fetch `./report.json` (when served over http)
 *  3. File picker button + drag-drop zone (works with file:// protocol)
 *
 * Multiple reports are merged by concatenating entries and deduplicating by
 * the `source` field.
 */
export function renderViewerHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>metabench report</title>
<style>
${reportViewerCss()}
</style>
</head>
<body>
<div class="hero-grid"></div>
<main class="wrap">
  <header class="hero">
    <span class="kicker">metabench report</span>
    <h1>Agent results <em>under test</em><span id="hero-summary">no reports loaded</span></h1>
    <div class="readout">
      <div class="meta"><span class="lbl">generated</span><span class="val" id="hero-generated">\u2014</span></div>
      <div class="gauge" style="--c:var(--correct)"><span class="g-lbl">harnesses</span><span class="g-val" id="hero-harnesses">0</span><span class="g-note">distinct harness/model rows</span></div>
      <div class="gauge" style="--c:var(--score)"><span class="g-lbl">tasks</span><span class="g-val" id="hero-tasks">0</span><span class="g-note">benchmark targets</span></div>
      <div class="gauge" style="--c:var(--cost)"><span class="g-lbl">summaries</span><span class="g-val" id="hero-summaries">0</span><span class="g-note">loaded result files</span></div>
    </div>
  </header>
  <div id="viewer-bar" class="viewer-bar" hidden></div>
  <div id="empty-state" class="empty-state">
    <div class="drop-zone" id="drop-zone">
      <p>Drop report.json files here or select them manually</p>
      <button type="button" id="pick-btn">Select report.json files</button>
      <p class="hint">Supports multiple reports \u2014 entries are merged and deduplicated by source path</p>
    </div>
  </div>
  <div id="report-body"></div>
</main>
<input type="file" id="file-input" accept=".json,application/json" multiple hidden>
<script>
${VIEWER_SCRIPT}
</script>
</body>
</html>`;
}

function renderChartTables(report: Report): string {
  let md = "## Chart data\n\n";
  md += "### Cost vs completion\n\n";
  md += "| Task | Harness · Model | Cost ($) | Completion (%) |\n";
  md += "|---|---|---:|---:|\n";
  for (const p of report.charts.cost_vs_completion) {
    md += `| ${p.suite}/${p.task} | ${p.harness} · ${p.model} | ${p.cost_usd.toFixed(4)} | ${p.completion.toFixed(1)} |\n`;
  }
  md += "\n### Cost vs score\n\n";
  if (report.charts.cost_vs_score.length === 0) {
    md += "No score-bearing summaries found.\n\n";
    return md;
  }
  md += "| Task | Harness · Model | Cost ($) | Score | Label |\n";
  md += "|---|---:|---:|---:|---|\n";
  for (const p of report.charts.cost_vs_score) {
    md += `| ${p.suite}/${p.task} | ${p.harness} · ${p.model} | ${p.cost_usd.toFixed(4)} | ${p.score!.toFixed(3)} | ${p.score_label ?? "score"} |\n`;
  }
  md += "\n";
  return md;
}

function chartPoint(e: ReportEntry): ReportChartPoint {
  const s = e.summary;
  const score = s.correctness.score.n > 0 ? s.correctness.score.mean : undefined;
  return {
    suite: e.suite,
    task: e.task,
    harness: e.harness,
    model: e.model,
    cost_usd: preferredCost(s).mean,
    completion: s.correctness.completion.mean,
    ...(typeof score === "number" ? { score } : {}),
    ...(s.correctness.score.n > 0 ? { score_label: s.correctness.score_label ?? "score" } : {}),
    source: e.source,
  };
}

function preferredCost(summary: RunSummary): StatBlock {
  return summary.run_cost.computed_cost_usd.n > 0
    ? summary.run_cost.computed_cost_usd
    : summary.run_cost.cost_usd;
}

// Flag dimensions that differ across the rows for a task: such rows are NOT
// apples-to-apples and should not be read as a like-for-like comparison.
function comparabilityWarnings(list: ReportEntry[]): string[] {
  const out: string[] = [];
  const distinct = <T>(fn: (s: RunSummary) => T): Set<string> =>
    new Set(list.map((e) => JSON.stringify(fn(e.summary))));

  if (distinct((s) => s.benchmark.content_sha).size > 1) {
    out.push("benchmark content differs (content_sha) — different task versions");
  }
  if (distinct((s) => [s.execution.docker_enabled, s.execution.isolated]).size > 1) {
    out.push("mixed docker/host or isolation modes");
  }
  if (distinct((s) => [s.execution.network_mode ?? "open", s.execution.network_enforced ?? false]).size > 1) {
    out.push("mixed agent network policy (open vs airtight)");
  }
  for (const e of list.filter((x) => x.model === "<unknown>")) {
    out.push(`model unknown for ${e.harness} (pin --model / METABENCH_*_MODEL — cost not computed)`);
  }
  return out;
}

function fmt(stat: StatBlock, digits = 3): string {
  if (stat.n === 0) return "—";
  if (stat.n === 1 || stat.stddev === 0) return stat.mean.toFixed(digits);
  return `${stat.mean.toFixed(digits)} ± ${stat.stddev.toFixed(digits)}`;
}

// ---------------------------------------------------------------------------
// Viewer CSS — shared with the landing page visual tokens. Additional rules
// for the viewer-only UI (drop zone, loaded-reports bar) are appended below.
// ---------------------------------------------------------------------------

function reportViewerCss(): string {
  return String.raw`
:root{
  --ink:#0a0b0d;
  --ink-2:#101316;
  --ink-3:#171b1f;
  --line:rgba(233,238,245,.09);
  --line-2:rgba(233,238,245,.18);
  --bone:#ecebe6;
  --bone-dim:#b7bbc0;
  --mute:#7c838b;
  --signal:#cdf24a;
  --signal-deep:#9bbd2f;
  --correct:#5fe3a1;
  --score:#5bc7ff;
  --cost:#ffb44c;
  --danger:#ff7a59;
  --serif:Georgia,serif;
  --sans:system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;
  --mono:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,"Liberation Mono",monospace;
  --maxw:1180px;
}
*{box-sizing:border-box;margin:0;padding:0}
body{background:var(--ink);color:var(--bone);font-family:var(--sans);line-height:1.6;-webkit-font-smoothing:antialiased;overflow-x:hidden}
body::after{content:"";position:fixed;inset:0;pointer-events:none;z-index:9999;opacity:.035;mix-blend-mode:overlay;background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='160' height='160'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='0.85' numOctaves='3'/%3E%3C/filter%3E%3Crect width='100%25' height='100%25' filter='url(%23n)'/%3E%3C/svg%3E")}
.wrap{max-width:var(--maxw);margin:0 auto;padding:0 28px}
.hero-grid{position:fixed;inset:-2px;z-index:-1;pointer-events:none;background-image:linear-gradient(var(--line) 1px,transparent 1px),linear-gradient(90deg,var(--line) 1px,transparent 1px);background-size:54px 54px;-webkit-mask-image:radial-gradient(120% 80% at 70% 0%,#000 25%,transparent 78%);mask-image:radial-gradient(120% 80% at 70% 0%,#000 25%,transparent 78%);opacity:.7}
.kicker{font-family:var(--mono);font-size:.72rem;letter-spacing:.22em;text-transform:uppercase;color:var(--signal-deep);display:inline-flex;align-items:center;gap:.6em}
.kicker::before{content:"//";color:var(--signal);opacity:.7}
.hero{position:relative;padding:clamp(58px,10vh,110px) 0 62px}
.hero h1{font-family:var(--serif);font-weight:400;font-size:clamp(3rem,8vw,6.8rem);line-height:1.02;letter-spacing:-.02em;margin:24px 0 0;max-width:14ch}
.hero h1 em{font-style:italic;color:var(--signal)}
.hero h1 span{display:block;color:var(--bone-dim);font-family:var(--sans);font-size:.18em;line-height:1.5;letter-spacing:0;margin-top:16px}
.readout{margin-top:48px;border:1px solid var(--line);border-radius:4px;background:linear-gradient(180deg,rgba(23,27,31,.7),rgba(16,19,22,.5));display:grid;grid-template-columns:minmax(220px,1.1fr) repeat(3,1fr);overflow:hidden}
.meta{padding:20px 24px;border-right:1px solid var(--line);display:flex;flex-direction:column;justify-content:center;gap:6px;min-width:0}
.meta .lbl,.g-lbl{font-family:var(--mono);font-size:.64rem;letter-spacing:.16em;color:var(--mute);text-transform:uppercase}
.meta .val{font-family:var(--mono);font-size:.82rem;color:var(--bone);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.gauge{padding:20px 24px;border-right:1px solid var(--line);display:flex;flex-direction:column;gap:7px}
.gauge:last-child{border-right:0}
.gauge .g-lbl{display:flex;align-items:center;gap:.5em}
.gauge .g-lbl::before{content:"";width:7px;height:7px;border-radius:50%;background:var(--c)}
.gauge .g-val{font-family:var(--serif);font-size:2.5rem;line-height:1;color:var(--c)}
.gauge .g-note{font-family:var(--mono);font-size:.68rem;color:var(--mute)}
section{position:relative;padding:72px 0;border-top:1px solid var(--line)}
.sec-head{display:flex;align-items:flex-end;justify-content:space-between;gap:24px;margin-bottom:32px;flex-wrap:wrap}
.sec-head h2{font-family:var(--serif);font-weight:400;font-size:clamp(2rem,4.4vw,3.4rem);line-height:1.02;letter-spacing:-.015em}
.sec-no{font-family:var(--serif);font-style:italic;font-size:clamp(2.4rem,5vw,4rem);color:var(--line-2);line-height:.8}
.summary-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:16px;align-items:stretch}
.sample-report-card{border:1px solid var(--line);border-radius:5px;background:var(--ink-2);padding:20px;display:flex;flex-direction:column;gap:14px;min-width:0}
.src-head{display:flex;align-items:center;justify-content:space-between;gap:12px;font-family:var(--mono);font-size:.6rem;letter-spacing:.13em;text-transform:uppercase;color:var(--mute)}
.sample-report-card h3{font-family:var(--mono);font-size:1rem;font-weight:500;color:var(--bone);letter-spacing:0}
.src-stats{display:grid;grid-template-columns:repeat(3,1fr);gap:8px;margin-top:auto}
.src-stats span{border:1px solid var(--line);border-radius:4px;padding:10px 9px;font-family:var(--mono);font-size:.58rem;letter-spacing:.08em;text-transform:uppercase;color:var(--mute);min-width:0}
.src-stats b{display:block;font-size:.9rem;letter-spacing:0;text-transform:none;color:var(--bone);margin-bottom:4px;white-space:nowrap}
.meter{height:8px;background:var(--ink);border:1px solid var(--line);border-radius:99px;overflow:hidden}
.meter i{display:block;height:100%;background:var(--signal)}
.report-panel{border:1px solid var(--line);border-radius:5px;background:var(--ink-2);overflow:hidden}
.report-title{display:flex;align-items:center;justify-content:space-between;gap:14px;padding:16px 18px;border-bottom:1px solid var(--line)}
.report-title .rt-k{font-family:var(--mono);font-size:.66rem;letter-spacing:.16em;text-transform:uppercase;color:var(--signal)}
.report-title .rt-v{font-family:var(--mono);font-size:.76rem;color:var(--bone-dim)}
.report-table-wrap{overflow-x:auto}
.report-table{width:100%;border-collapse:collapse;font-family:var(--mono);font-size:.76rem;min-width:760px}
.report-table--matrix{min-width:980px}
.report-table th,.report-table td{padding:13px 16px;border-bottom:1px solid var(--line);text-align:left;white-space:nowrap;vertical-align:top}
.report-table th{font-size:.62rem;letter-spacing:.13em;text-transform:uppercase;color:var(--mute);font-weight:500;background:rgba(255,255,255,.015)}
.report-table td{color:var(--bone-dim)}
.report-table .task{color:var(--bone);white-space:normal;min-width:230px}
.report-table b{display:block;color:var(--bone);font-weight:600;margin-bottom:3px}
.report-table span{display:block;color:var(--mute);font-size:.68rem}
.report-table .ok,.ok{color:var(--correct)}
.report-table .warn,.warn{color:var(--cost)}
.report-table .bad,.bad{color:var(--danger)}
.report-table .missing,.mute{color:var(--mute)}
.empty{padding:34px}
/* ---- viewer UI: loaded-reports bar + drop zone ---- */
.viewer-bar{display:flex;align-items:center;gap:14px;flex-wrap:wrap;padding:14px 18px;margin-bottom:24px;border:1px solid var(--line);border-radius:5px;background:var(--ink-2);font-family:var(--mono);font-size:.72rem}
.viewer-bar[hidden]{display:none}
.vb-count{color:var(--signal);letter-spacing:.13em;text-transform:uppercase;font-size:.64rem}
.vb-file{color:var(--bone-dim);padding:4px 10px;border:1px solid var(--line);border-radius:3px;max-width:320px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.vb-add,.vb-clear{background:transparent;border:1px solid var(--line-2);color:var(--bone);padding:6px 14px;border-radius:4px;font-family:var(--mono);font-size:.66rem;letter-spacing:.1em;text-transform:uppercase;cursor:pointer;transition:border-color .15s,color .15s}
.vb-add:hover{border-color:var(--signal);color:var(--signal)}
.vb-clear{border-color:var(--danger);color:var(--danger)}
.vb-clear:hover{background:var(--danger);color:var(--ink)}
.vb-spacer{flex:1}
.empty-state{padding:48px 0;text-align:center}
.empty-state[hidden]{display:none}
.drop-zone{border:2px dashed var(--line-2);border-radius:8px;padding:48px 32px;display:flex;flex-direction:column;align-items:center;gap:16px;transition:border-color .2s,background .2s}
.drop-zone.drag-over{border-color:var(--signal);background:rgba(205,242,74,.04)}
.drop-zone p{color:var(--bone-dim);font-size:.9rem;margin:0}
.drop-zone .hint{color:var(--mute);font-size:.72rem;font-family:var(--mono)}
.drop-zone button{background:var(--signal);color:var(--ink);border:none;padding:12px 28px;border-radius:5px;font-family:var(--mono);font-size:.74rem;letter-spacing:.12em;text-transform:uppercase;font-weight:600;cursor:pointer;transition:opacity .15s}
.drop-zone button:hover{opacity:.85}
@media(max-width:920px){.summary-grid{grid-template-columns:1fr}.readout{grid-template-columns:1fr 1fr}.meta{grid-column:1/-1;border-right:0;border-bottom:1px solid var(--line)}}
@media(max-width:620px){.wrap{padding:0 18px}.readout{grid-template-columns:1fr}.gauge{border-right:0;border-bottom:1px solid var(--line)}.src-stats{grid-template-columns:1fr}}
`;
}

// ---------------------------------------------------------------------------
// Viewer script — vanilla JS (no framework, no deps). Ports the rendering
// logic that used to live server-side. All HTML is built via
// array.join('') to avoid backtick/${} conflicts with the outer TS template
// literal that embeds this string.
// ---------------------------------------------------------------------------

const VIEWER_SCRIPT = `'use strict';
(function(){
  var loadedReports=[];
  var reportBody=document.getElementById('report-body');
  var emptyState=document.getElementById('empty-state');
  var viewerBar=document.getElementById('viewer-bar');

  // --- Utilities ---
  function esc(v){
    return String(v).replace(/&/g,'&amp;').replace(/</g,'&lt;')
      .replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;');
  }
  function statVal(stat){return stat&&stat.n>0?stat.mean:null;}
  function fmtNum(v,d){d=d||1;return Number.isFinite(v)?v.toFixed(d):'-';}
  function clamp(v,min,max){return Math.min(max,Math.max(min,v));}
  function fmt(stat,digits){
    digits=digits||3;
    if(stat.n===0)return '\\u2014';
    if(stat.n===1||stat.stddev===0)return stat.mean.toFixed(digits);
    return stat.mean.toFixed(digits)+' \\u00b1 '+stat.stddev.toFixed(digits);
  }
  function fmtStat(stat,digits){return statVal(stat)===null?'-':fmt(stat,digits);}
  function prefCost(s){
    return s.run_cost.computed_cost_usd.n>0
      ?s.run_cost.computed_cost_usd:s.run_cost.cost_usd;
  }
  function harnessLbl(e){return e.harness+' \\u00b7 '+e.model;}

  function chartPoint(e){
    var s=e.summary;
    var score=s.correctness.score.n>0?s.correctness.score.mean:undefined;
    var p={suite:e.suite,task:e.task,harness:e.harness,model:e.model,
      cost_usd:prefCost(s).mean,completion:s.correctness.completion.mean,source:e.source};
    if(typeof score==='number')p.score=score;
    if(s.correctness.score.n>0)p.score_label=s.correctness.score_label||'score';
    return p;
  }

  // --- Grouping ---
  function groupTasks(entries){
    var map={};
    for(var i=0;i<entries.length;i++){
      var e=entries[i];
      var key=e.suite+'/'+e.task;
      if(!map[key])map[key]=[];
      map[key].push(e);
    }
    var sorted=Object.keys(map).sort();
    var result=[];
    for(var j=0;j<sorted.length;j++){
      result.push({key:sorted[j],entries:map[sorted[j]]});
    }
    return result;
  }

  function summarizeHarnesses(entries){
    var out={};
    for(var i=0;i<entries.length;i++){
      var e=entries[i];
      var label=harnessLbl(e);
      if(!out[label])out[label]={count:0,completionTotal:0,fullPasses:0,costTotal:0,wallTotal:0};
      var s=out[label];
      var c=statVal(e.summary.correctness.completion)||0;
      s.count++;s.completionTotal+=c;
      s.fullPasses+=c>=100?1:0;
      s.costTotal+=prefCost(e.summary).mean;
      s.wallTotal+=statVal(e.summary.run_cost.wall_clock_seconds)||0;
    }
    var sorted=Object.keys(out).sort();
    var result=[];
    for(var j=0;j<sorted.length;j++){
      result.push({label:sorted[j],stats:out[sorted[j]]});
    }
    return result;
  }

  function comparabilityWarnings(list){
    var out=[];
    var distinct=function(fn){
      var set={};
      for(var i=0;i<list.length;i++)set[JSON.stringify(fn(list[i].summary))]=true;
      return Object.keys(set);
    };
    if(distinct(function(s){return s.benchmark.content_sha;}).length>1)
      out.push('benchmark content differs (content_sha) \\u2014 different task versions');
    if(distinct(function(s){return [s.execution.docker_enabled,s.execution.isolated];}).length>1)
      out.push('mixed docker/host or isolation modes');
    if(distinct(function(s){return [s.execution.network_mode||'open',s.execution.network_enforced||false];}).length>1)
      out.push('mixed agent network policy (open vs airtight)');
    for(var i=0;i<list.length;i++){
      if(list[i].model==='<unknown>')
        out.push('model unknown for '+list[i].harness+' (pin --model / METABENCH_*_MODEL \\u2014 cost not computed)');
    }
    return out;
  }

  // --- Rendering ---
  function renderHarnessCard(label,s){
    var avg=s.count>0?s.completionTotal/s.count:0;
    return ['<article class="sample-report-card">',
      '<div class="src-head"><span>',esc(label),'</span><span>',s.count,' rows</span></div>',
      '<h3>',fmtNum(avg,1),'% average completion</h3>',
      '<div class="src-stats">',
        '<span><b>',s.fullPasses,'/',s.count,'</b> fully passed</span>',
        '<span><b>$',fmtNum(s.costTotal,4),'</b> total cost</span>',
        '<span><b>',fmtNum(s.wallTotal,1),'s</b> wall time</span>',
      '</div>',
      '<div class="meter"><i style="width:',clamp(avg,0,100).toFixed(1),'%"></i></div>',
    '</article>'].join('');
  }

  function renderMatrixCell(entry){
    if(!entry)return '<td class="missing">-</td>';
    var s=entry.summary;
    var c=statVal(s.correctness.completion);
    var sc=statVal(s.correctness.score);
    var w=statVal(s.run_cost.wall_clock_seconds);
    var tone=c===null?'missing':c>=100?'ok':c>0?'warn':'bad';
    return ['<td class="',tone,'">',
      '<b>',fmtStat(s.correctness.completion,1),'%</b>',
      '<span>',sc===null?'score -':'score '+fmtNum(sc,3),'</span>',
      '<span>$',fmtNum(prefCost(s).mean,4),' / ',w===null?'-':fmtNum(w,1)+'s','</span>',
    '</td>'].join('');
  }

  function renderMatrixRow(task,entries,harnesses){
    var byH={};
    for(var i=0;i<entries.length;i++)byH[harnessLbl(entries[i])]=entries[i];
    var cells=[];
    for(var j=0;j<harnesses.length;j++)cells.push(renderMatrixCell(byH[harnesses[j]]));
    var warnings=comparabilityWarnings(entries);
    var warnHtml=warnings.length>0
      ?'<tr class="warn-row"><td colspan="'+(harnesses.length+1)+'" class="mute" style="padding:6px 16px;font-size:.66rem">\\u26a0 '+esc(warnings.join('; '))+'</td></tr>'
      :'';
    return warnHtml+'<tr><td class="task">'+esc(task)+'</td>'+cells.join('')+'</tr>';
  }

  function renderChartRow(p,hasScore){
    var tone=p.completion>=100?'ok':p.completion>0?'warn':'bad';
    var scoreCell='';
    if(hasScore){
      if(typeof p.score==='number'){
        scoreCell='<td>'+fmtNum(p.score,3)+' <span class="mute">'+esc(p.score_label||'score')+'</span></td>';
      }else{
        scoreCell='<td class="missing">-</td>';
      }
    }
    return ['<tr>',
      '<td>',esc(p.suite+'/'+p.task),'</td>',
      '<td>',esc(p.harness+' \\u00b7 '+p.model),'</td>',
      '<td>$',fmtNum(p.cost_usd,4),'</td>',
      '<td class="',tone,'">',fmtNum(p.completion,1),'%</td>',
      scoreCell,
    '</tr>'].join('');
  }

  function renderReport(entries,charts,generatedAt){
    var tasks=groupTasks(entries);
    var harnesses=[];
    var seen={};
    for(var i=0;i<entries.length;i++){
      var lbl=harnessLbl(entries[i]);
      if(!seen[lbl]){seen[lbl]=true;harnesses.push(lbl);}
    }
    harnesses.sort();
    var hs=summarizeHarnesses(entries);
    var hasScore=charts.cost_vs_score.length>0;

    // Hero
    document.getElementById('hero-summary').textContent=
      entries.length+' summaries across '+tasks.length+' task(s)';
    document.getElementById('hero-harnesses').textContent=harnesses.length;
    document.getElementById('hero-tasks').textContent=tasks.length;
    document.getElementById('hero-summaries').textContent=entries.length;
    if(generatedAt){
      document.getElementById('hero-generated').textContent=generatedAt;
    }

    // Body
    var html='';
    if(entries.length===0){
      html='<section><div class="report-panel empty"><span class="kicker">empty</span><h2>No summaries found</h2></div></section>';
    }else{
      // 01: Harness overview
      var cards=[];
      for(var h=0;h<hs.length;h++)cards.push(renderHarnessCard(hs[h].label,hs[h].stats));
      html+='<section>'+
        '<div class="sec-head"><div><span class="kicker">aggregate</span><h2>Harness overview</h2></div><div class="sec-no">01</div></div>'+
        '<div class="summary-grid">'+cards.join('\\n')+'</div>'+
      '</section>';

      // 02: Task x harness matrix
      var rows=[];
      for(var r=0;r<tasks.length;r++){
        rows.push(renderMatrixRow(tasks[r].key,tasks[r].entries,harnesses));
      }
      var ths=harnesses.map(function(h){return '<th>'+esc(h)+'</th>';}).join('');
      html+='<section>'+
        '<div class="sec-head"><div><span class="kicker">matrix</span><h2>Task by harness</h2></div><div class="sec-no">02</div></div>'+
        '<div class="report-panel">'+
          '<div class="report-title"><span class="rt-k">completion, score, cost, wall time</span><span class="rt-v">'+tasks.length+' task(s)</span></div>'+
          '<div class="report-table-wrap">'+
            '<table class="report-table report-table--matrix">'+
              '<thead><tr><th>Task</th>'+ths+'</tr></thead>'+
              '<tbody>'+rows.join('\\n')+'</tbody>'+
            '</table>'+
          '</div>'+
        '</div>'+
      '</section>';

      // 03: Cost vs completion chart
      var chartRows=[];
      for(var c=0;c<charts.cost_vs_completion.length;c++){
        chartRows.push(renderChartRow(charts.cost_vs_completion[c],hasScore));
      }
      html+='<section>'+
        '<div class="sec-head"><div><span class="kicker">charts</span><h2>Cost versus completion</h2></div><div class="sec-no">03</div></div>'+
        '<div class="report-panel">'+
          '<div class="report-title"><span class="rt-k">chart data</span><span class="rt-v">'+charts.cost_vs_completion.length+' point(s)</span></div>'+
          '<div class="report-table-wrap">'+
            '<table class="report-table">'+
              '<thead><tr><th>Task</th><th>Harness</th><th>Cost</th><th>Completion</th>'+(hasScore?'<th>Score</th>':'')+'</tr></thead>'+
              '<tbody>'+chartRows.join('\\n')+'</tbody>'+
            '</table>'+
          '</div>'+
        '</div>'+
      '</section>';
    }

    reportBody.innerHTML=html;
    emptyState.hidden=true;
    viewerBar.hidden=false;
  }

  function showEmpty(){
    reportBody.innerHTML='';
    emptyState.hidden=false;
    viewerBar.hidden=true;
    document.getElementById('hero-summary').textContent='no reports loaded';
    document.getElementById('hero-harnesses').textContent='0';
    document.getElementById('hero-tasks').textContent='0';
    document.getElementById('hero-summaries').textContent='0';
  }

  function mergeReports(reports){
    var seen={};
    var entries=[];
    for(var i=0;i<reports.length;i++){
      var r=reports[i];
      if(!r||r.schema!=='metabench/report/v1')continue;
      for(var j=0;j<r.entries.length;j++){
        var e=r.entries[j];
        if(!seen[e.source]){seen[e.source]=true;entries.push(e);}
      }
    }
    var points=[];
    for(var k=0;k<entries.length;k++)points.push(chartPoint(entries[k]));
    return{
      entries:entries,
      charts:{
        cost_vs_completion:points,
        cost_vs_score:points.filter(function(p){return typeof p.score==='number';})
      },
      generated_at:new Date().toISOString()
    };
  }

  function addReport(report){
    if(!report||report.schema!=='metabench/report/v1'){
      console.warn('Skipping report with wrong or missing schema');
      return false;
    }
    loadedReports.push(report);
    renderMerged();
    updateViewerBar();
    return true;
  }

  function renderMerged(){
    if(loadedReports.length===0){showEmpty();return;}
    var merged=mergeReports(loadedReports);
    var genAt=loadedReports.length===1?loadedReports[0].generated_at:merged.generated_at;
    renderReport(merged.entries,merged.charts,genAt);
  }

  function updateViewerBar(){
    if(loadedReports.length===0){
      viewerBar.hidden=true;
      viewerBar.innerHTML='';
      return;
    }
    viewerBar.hidden=false;
    var items=[];
    items.push('<span class="vb-count">'+loadedReports.length+' report(s) loaded</span>');
    for(var i=0;i<loadedReports.length;i++){
      var name=loadedReports[i].generated_at||('report '+(i+1));
      items.push('<span class="vb-file">'+esc(name)+'</span>');
    }
    items.push('<span class="vb-spacer"></span>');
    items.push('<button class="vb-add" type="button" id="vb-add-btn">+ Add more</button>');
    items.push('<button class="vb-clear" type="button" id="vb-clear-btn">Clear</button>');
    viewerBar.innerHTML=items.join('');
    document.getElementById('vb-add-btn').addEventListener('click',function(){
      document.getElementById('file-input').click();
    });
    document.getElementById('vb-clear-btn').addEventListener('click',function(){
      loadedReports=[];
      showEmpty();
      updateViewerBar();
    });
  }

  // --- Loading ---
  async function loadFromUrl(url){
    var res=await fetch(url);
    if(!res.ok)throw new Error('Failed to fetch '+url+': '+res.status);
    return res.json();
  }
  async function loadFromFile(file){
    var text=await file.text();
    return JSON.parse(text);
  }

  // --- File picker ---
  document.getElementById('file-input').addEventListener('change',async function(e){
    for(var i=0;i<e.target.files.length;i++){
      try{
        var r=await loadFromFile(e.target.files[i]);
        addReport(r);
      }catch(err){
        console.error('Failed to load '+e.target.files[i].name+':',err);
      }
    }
    e.target.value='';
  });

  // --- Pick button ---
  document.getElementById('pick-btn').addEventListener('click',function(){
    document.getElementById('file-input').click();
  });

  // --- Drag-drop ---
  var dropZone=document.getElementById('drop-zone');
  dropZone.addEventListener('dragover',function(e){
    e.preventDefault();
    dropZone.classList.add('drag-over');
  });
  dropZone.addEventListener('dragleave',function(){
    dropZone.classList.remove('drag-over');
  });
  dropZone.addEventListener('drop',async function(e){
    e.preventDefault();
    dropZone.classList.remove('drag-over');
    for(var i=0;i<e.dataTransfer.files.length;i++){
      var f=e.dataTransfer.files[i];
      if(f.name.endsWith('.json')){
        try{
          var r=await loadFromFile(f);
          addReport(r);
        }catch(err){
          console.error('Failed to load '+f.name+':',err);
        }
      }
    }
  });

  // --- Init ---
  async function init(){
    // 1. URL params: ?src=path.json
    var params=new URLSearchParams(location.search);
    var srcs=params.getAll('src');
    if(srcs.length>0){
      for(var i=0;i<srcs.length;i++){
        try{
          var r=await loadFromUrl(srcs[i]);
          addReport(r);
        }catch(e){
          console.error('Failed to load '+srcs[i]+':',e);
        }
      }
    }
    // 2. Try auto-loading ./report.json
    if(loadedReports.length===0){
      try{
        var r2=await loadFromUrl('report.json');
        addReport(r2);
      }catch(e){
        // No report.json found — show empty state
      }
    }
    // 3. If still empty, show empty state
    if(loadedReports.length===0){
      showEmpty();
    }
  }

  init();
})();`;

export async function writeReport(
  outDir: string,
  report: Report,
  markdown: string,
  options: WriteReportOptions = {},
): Promise<void> {
  await mkdir(outDir, { recursive: true });
  await writeFile(join(outDir, "report.json"), JSON.stringify(report, null, 2) + "\n", "utf8");
  await writeFile(join(outDir, "report.md"), markdown, "utf8");
  if (options.html) {
    await writeFile(join(outDir, "report.html"), options.html, "utf8");
  }
}
