import type { RunSummary } from "./aggregate.js";
import type { ConsumptionPlan } from "./plan.js";
import type { RunResult } from "./schema.js";
import { BUILTIN_AS_OF, BUILTIN_PRICES, type PriceRule } from "./pricing.js";

export interface ReportEntry {
  suite: string;
  task: string;
  harness: string;
  model: string;
  summary: RunSummary;
  source: string;
}

// The report file carries only raw per-repeat results. Every derived view —
// per-benchmark aggregates, cross-harness cost, and chart points — is computed
// at open time by the consumer (the embedded viewer script, or the CLI).
export interface Report {
  schema: "metabench/report/v1";
  generated_at: string;
  results: RunResult[];
}

export function buildReport(results: RunResult[]): Report {
  return {
    schema: "metabench/report/v1",
    generated_at: new Date().toISOString(),
    results,
  };
}

export function renderViewerHtml(
  report?: Report,
  pricing?: { asOf: string; rules: PriceRule[] },
  options?: {
    embedded?: boolean;
    modelEfforts?: Record<string, string>;
    taskDescriptions?: Record<string, string>;
    plan?: ConsumptionPlan;
  },
): string {
  const embeddedJson = report
    ? `\n<script type="application/json" id="embedded-report">${JSON.stringify(report).replace(/</g, "\\u003c")}</script>`
    : "";
  // The client prices raw tokens against this table, so cross-harness cost is
  // derived in the viewer rather than persisted on each result.
  const table = pricing ?? { asOf: BUILTIN_AS_OF, rules: BUILTIN_PRICES };
  const embeddedPrices = `\n<script type="application/json" id="embedded-prices">${JSON.stringify(table).replace(/</g, "\\u003c")}</script>`;
  // Embedded mode (e.g. the landing page report popup) hides the standalone-only
  // report-loading status and controls.
  const embeddedConfig = options?.embedded
    ? `\n<script type="application/json" id="embedded-config">${JSON.stringify(options).replace(/</g, "\\u003c")}</script>`
    : "";
  const embeddedPlan = options?.plan
    ? `\n<script type="application/json" id="embedded-plan">${JSON.stringify(options.plan).replace(/</g, "\\u003c")}</script>`
    : "";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Metabench report</title>
<style>
${reportViewerCss()}
</style>
</head>
<body>
<div class="hero-grid"></div>
<main class="wrap">
  <header class="hero">
    <span class="kicker">Metabench report</span>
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
<dialog id="chart-dialog" class="chart-dialog" aria-labelledby="chart-dialog-title">
  <div class="chart-dialog__head">
    <h2 id="chart-dialog-title">Chart</h2>
    <form method="dialog"><button class="chart-dialog__close" type="submit" aria-label="Close enlarged chart">&times;</button></form>
  </div>
  <div id="chart-dialog-body" class="chart-dialog__body"></div>
</dialog>
<input type="file" id="file-input" accept=".json,application/json" multiple hidden>${embeddedPrices}${embeddedJson}${embeddedConfig}${embeddedPlan}
<script>
${VIEWER_SCRIPT}
</script>
</body>
</html>`;
}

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
*{scrollbar-width:thin;scrollbar-color:rgba(233,238,245,.22) transparent}
*::-webkit-scrollbar{width:10px;height:10px}
*::-webkit-scrollbar-track{background:transparent}
*::-webkit-scrollbar-thumb{background:linear-gradient(180deg,rgba(233,238,245,.24),rgba(205,242,74,.20));border:3px solid transparent;border-radius:999px;background-clip:padding-box}
*::-webkit-scrollbar-thumb:hover{background:linear-gradient(180deg,rgba(233,238,245,.34),rgba(205,242,74,.34));background-clip:padding-box}
*::-webkit-scrollbar-corner{background:transparent}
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
.chart-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px;align-items:stretch}
.chart-grid>.chart-panel:only-child{grid-column:1/-1}
.chart-panel{border:1px solid var(--line);border-radius:5px;background:var(--ink-2);overflow:hidden;min-width:0}
.chart-panel[data-chart-popup]{cursor:zoom-in;transition:border-color .15s}
.chart-panel[data-chart-popup]:hover{border-color:var(--line-2)}
.chart-head{display:flex;align-items:flex-start;justify-content:space-between;gap:14px;padding:16px 18px;border-bottom:1px solid var(--line)}
.chart-head h3{font-family:var(--mono);font-size:1rem;font-weight:500;color:var(--bone);letter-spacing:0;line-height:1.35}
.chart-actions{display:flex;align-items:center;gap:10px}
.chart-head span{font-family:var(--mono);font-size:.68rem;letter-spacing:.12em;text-transform:uppercase;color:var(--mute);white-space:nowrap}
.chart-expand{border:1px solid var(--line-2);border-radius:4px;background:transparent;color:var(--bone-dim);padding:5px 8px;font-family:var(--mono);font-size:.62rem;letter-spacing:.08em;text-transform:uppercase;cursor:pointer}
.chart-expand:hover,.chart-expand:focus-visible{border-color:var(--signal);color:var(--signal)}
.chart-expand:focus-visible,.chart-dialog__close:focus-visible{outline:2px solid var(--signal);outline-offset:2px}
.chart-frame{padding:14px 14px 16px}
.scatter{display:block;width:100%;height:auto;overflow:visible}
.chart-grid-line{stroke:rgba(233,238,245,.08);stroke-width:1}
.chart-axis{stroke:rgba(233,238,245,.28);stroke-width:1.1}
.chart-tick{fill:var(--mute);font-family:var(--mono);font-size:12px}
.chart-axis-title{fill:var(--bone-dim);font-family:var(--mono);font-size:12px;letter-spacing:.08em;text-transform:uppercase}
.chart-dot{stroke:var(--ink);stroke-width:2;opacity:.95}
.chart-dot--completion{fill:var(--correct)}
.chart-dot--score{fill:var(--score)}
.chart-point:hover .chart-dot{r:7;opacity:1}
.chart-point{cursor:zoom-in}
.chart-hit{fill:transparent;pointer-events:all}
.chart-tooltip{opacity:0;pointer-events:none;transition:opacity .12s}
.chart-tooltip-scale{transform-box:fill-box;transform:scale(.35);transition:transform .16s cubic-bezier(.22,.9,.28,1.2)}
.chart-tooltip.active .chart-tooltip-scale{transform:scale(1)}
@media (prefers-reduced-motion:reduce){.chart-tooltip-scale{transition:none;transform:none}}
.chart-tooltip.active{opacity:1}
.chart-label-pill.chart-tooltip-pill{fill:var(--ink);stroke:var(--cost)}
.chart-label-text.chart-tooltip-cost{fill:var(--cost)}
.chart-label-pill{fill:rgba(16,19,22,.94);stroke:rgba(233,238,245,.22);stroke-width:1}
.chart-label-text{fill:var(--bone);font-family:var(--mono);font-size:12px;letter-spacing:.04em;pointer-events:none}
.chart-label>.chart-label-text{font-size:9px}
.chart-tooltip .chart-label-text{font-size:11px;letter-spacing:.02em}
.chart-caption{display:flex;align-items:center;justify-content:space-between;gap:14px;margin-top:10px;color:var(--mute);font-family:var(--mono);font-size:.7rem}
.chart-caption b{color:var(--bone-dim);font-weight:500}
.chart-empty{padding:36px 18px;color:var(--mute);font-family:var(--mono);font-size:.72rem;line-height:1.6}
.chart-dialog{width:min(1120px,calc(100vw - 32px));max-width:none;max-height:calc(100dvh - 32px);margin:auto;padding:0;border:1px solid var(--line-2);border-radius:9px;background:linear-gradient(180deg,var(--ink-3),var(--ink-2));color:var(--bone);overflow:hidden}
.chart-dialog::backdrop{background:rgba(4,5,6,.74);backdrop-filter:blur(7px)}
.chart-dialog__head{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:14px 18px;border-bottom:1px solid var(--line);background:var(--ink-2)}
.chart-dialog__head h2{font-family:var(--mono);font-size:1rem;font-weight:500}
.chart-dialog__close{width:36px;height:36px;border:1px solid var(--line-2);border-radius:4px;background:transparent;color:var(--bone);font-size:1.35rem;line-height:1;cursor:pointer}
.chart-dialog__close:hover{border-color:var(--signal);color:var(--signal)}
.chart-dialog__body{max-height:calc(100dvh - 98px);padding:18px;overflow:auto}
.chart-dialog__body .chart-frame{min-width:720px;padding:0}
.chart-dialog__body .chart-caption{font-size:.78rem}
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
.report-table .task summary{cursor:pointer}
.report-table .task details p{max-width:420px;margin-top:8px;color:var(--bone-dim);font-size:.68rem;line-height:1.5;white-space:normal}
.report-table .task details p.fail{color:var(--danger)}
.report-table .harness-error{max-width:280px;margin-top:6px;color:var(--danger)}
.report-table .harness-error summary{cursor:pointer;font-size:.66rem;line-height:1.4}
.report-table .harness-error summary span{display:inline-block;max-width:250px;overflow:hidden;text-overflow:ellipsis;vertical-align:bottom;white-space:nowrap;color:var(--danger);font-size:inherit}
.report-table .harness-error__body{margin-top:6px}
.report-table td p.fail{color:var(--danger);white-space:normal;max-width:280px;margin:6px 0 0;font-size:.66rem;line-height:1.4}
.report-table b{display:block;color:var(--bone);font-weight:600;margin-bottom:3px}
.report-table span{display:block;color:var(--mute);font-size:.68rem}
.report-table .ok,.ok{color:var(--correct)}
.report-table .warn,.warn{color:var(--cost)}
.report-table .bad,.bad{color:var(--danger)}
.report-table .missing,.mute{color:var(--mute)}
.empty{padding:34px}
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
.cons-toolbar{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.cons-toggle{border:1px solid var(--line-2);background:transparent;color:var(--bone-dim);padding:6px 12px;border-radius:4px;font-family:var(--mono);font-size:.66rem;letter-spacing:.1em;text-transform:uppercase;cursor:pointer}
.cons-toggle[aria-pressed="true"]{border-color:var(--cost);color:var(--cost)}
.cons-legend{display:flex;gap:16px;font-family:var(--mono);font-size:.68rem;letter-spacing:.08em;text-transform:uppercase;color:var(--mute)}
.cons-swatch{display:inline-block;width:10px;height:10px;border-radius:2px;margin-right:6px;vertical-align:middle}
.cons-swatch--planned{background:rgba(233,238,245,.28)}
.cons-swatch--actual{background:var(--cost)}
.cons-row{display:grid;grid-template-columns:minmax(140px,180px) 1fr minmax(160px,220px);gap:12px;align-items:center;padding:10px 0;border-bottom:1px solid var(--line)}
.cons-key{font-family:var(--mono);font-size:.74rem;color:var(--bone-dim)}
.cons-bars{display:flex;flex-direction:column;gap:4px;min-width:0}
.cons-bar{height:8px;border-radius:99px;max-width:100%}
.cons-bar--planned{background:rgba(233,238,245,.28)}
.cons-bar--actual{background:var(--cost)}
.cons-vals{font-family:var(--mono);font-size:.7rem;color:var(--mute);text-align:right}
@media(max-width:920px){.summary-grid,.chart-grid{grid-template-columns:1fr}.readout{grid-template-columns:1fr 1fr}.meta{grid-column:1/-1;border-right:0;border-bottom:1px solid var(--line)}.cons-row{grid-template-columns:1fr}}
@media(max-width:620px){.wrap{padding:0 18px}.readout{grid-template-columns:1fr}.gauge{border-right:0;border-bottom:1px solid var(--line)}.src-stats{grid-template-columns:1fr}}
`;
}

const VIEWER_SCRIPT = `'use strict';
(function(){
  var loadedReports=[];
  var VIEWER_CONFIG={};
  try{
    var configEl=document.getElementById('embedded-config');
    if(configEl&&configEl.textContent)VIEWER_CONFIG=JSON.parse(configEl.textContent);
  }catch(err){console.warn('embedded config parse failed',err);}
  var EMBEDDED=!!document.getElementById('embedded-config');
  var reportBody=document.getElementById('report-body');
  var emptyState=document.getElementById('empty-state');
  var viewerBar=document.getElementById('viewer-bar');
  var chartDialog=document.getElementById('chart-dialog');
  var chartDialogTitle=document.getElementById('chart-dialog-title');
  var chartDialogBody=document.getElementById('chart-dialog-body');

  // Derivation: the report holds only raw results, so per-benchmark aggregates
  // and cross-harness cost are computed here (mirrors src/results aggregate.ts +
  // pricing.ts). The price table is embedded so cost is derived, not persisted.
  var PRICES={asOf:'',rules:[]};
  (function(){
    try{
      var el=document.getElementById('embedded-prices');
      if(el&&el.textContent)PRICES=JSON.parse(el.textContent);
    }catch(err){console.warn('price table parse failed',err);}
  })();
  function normalizeModelId(id){
    if(!id)return '';
    var parts=String(id).trim().toLowerCase().split('/').filter(Boolean);
    return parts.length?parts[parts.length-1]:'';
  }
  function priceFor(model){
    var id=normalizeModelId(model);
    if(!id)return null;
    for(var i=0;i<PRICES.rules.length;i++){
      if(id.indexOf(String(PRICES.rules[i].match).toLowerCase())===0)return PRICES.rules[i].price;
    }
    return null;
  }
  function computedCostFor(model,c){
    var p=priceFor(model);
    if(!p)return null;
    var cacheRead=(typeof p.cacheRead==='number')?p.cacheRead:p.input;
    var cacheWrite=(typeof p.cacheWrite==='number')?p.cacheWrite:p.input;
    return (c.tokens_in*p.input+c.tokens_out*p.output+c.cache_read_tokens*cacheRead+c.cache_creation_tokens*cacheWrite)/1000000;
  }
  // Mirrors aggregate.ts modelBreakdownFor/computedRepeatCost/modelSummary: the
  // repeat's per-model usage (persisted breakdown, else flat totals under
  // harness.model), all-or-nothing per-model pricing, and the group rollup.
  function modelBreakdownFor(r){
    if(r.run_cost.models&&r.run_cost.models.length)return r.run_cost.models;
    if(!r.harness.model)return [];
    var breakdown={model:r.harness.model,tokens_in:r.run_cost.tokens_in,tokens_out:r.run_cost.tokens_out,
      cache_read_tokens:r.run_cost.cache_read_tokens,cache_creation_tokens:r.run_cost.cache_creation_tokens};
    if(r.run_cost.cost_usd_available!==false)breakdown.cost_usd=r.run_cost.cost_usd;
    return [breakdown];
  }
  function usageBreakdownIsPartial(cost){
    var models=cost.models;
    if(!models||!models.length)return false;
    var flatTotal=cost.tokens_in+cost.tokens_out+cost.cache_read_tokens+cost.cache_creation_tokens;
    if(flatTotal===0)return false;
    var modelsTotal=0;
    for(var i=0;i<models.length;i++){
      var m=models[i];
      modelsTotal+=m.tokens_in+m.tokens_out+m.cache_read_tokens+m.cache_creation_tokens;
    }
    return modelsTotal<flatTotal*.95;
  }
  function computedRepeatCost(r){
    if(r.run_cost.usage_complete===false)return null;
    var models=r.run_cost.models;
    if(!models||!models.length||usageBreakdownIsPartial(r.run_cost)){
      return computedCostFor(r.harness.model,{tokens_in:r.run_cost.tokens_in,tokens_out:r.run_cost.tokens_out,
        cache_read_tokens:r.run_cost.cache_read_tokens,cache_creation_tokens:r.run_cost.cache_creation_tokens});
    }
    var total=0;
    for(var i=0;i<models.length;i++){
      var c=computedCostFor(models[i].model,models[i]);
      if(typeof c!=='number')return null;
      total+=c;
    }
    return total;
  }
  function modelSummaryFor(scored){
    if(scored.length===0)return [];
    // Object.create(null): model ids are external data — a plain {} would make
    // ids like "toString" hit inherited prototype keys and vanish.
    var acc=Object.create(null),order=[],i,j;
    for(i=0;i<scored.length;i++){
      var breakdown=modelBreakdownFor(scored[i]);
      for(j=0;j<breakdown.length;j++){
        var m=breakdown[j];
        if(!acc[m.model]){
          acc[m.model]={model:m.model,tokens_in:0,tokens_out:0,cache_read_tokens:0,cache_creation_tokens:0,
            raw_cost_known:true,cost_usd:0};
          order.push(m.model);
        }
        var a=acc[m.model];
        a.tokens_in+=m.tokens_in||0;a.tokens_out+=m.tokens_out||0;
        a.cache_read_tokens+=m.cache_read_tokens||0;a.cache_creation_tokens+=m.cache_creation_tokens||0;
        if(typeof m.cost_usd==='number'&&isFinite(m.cost_usd)){
          if(a.raw_cost_known)a.cost_usd+=m.cost_usd;
        }else{
          a.raw_cost_known=false;
          delete a.cost_usd;
        }
      }
    }
    order.sort();
    var out=[];
    for(i=0;i<order.length;i++){
      var s=acc[order[i]];
      s.tokens_in/=scored.length;s.tokens_out/=scored.length;
      s.cache_read_tokens/=scored.length;s.cache_creation_tokens/=scored.length;
      if(s.raw_cost_known)s.cost_usd/=scored.length;else delete s.cost_usd;
      delete s.raw_cost_known;
      var computed=computedCostFor(s.model,s);
      if(typeof computed==='number')s.computed_cost_usd=computed;
      out.push(s);
    }
    return out;
  }
  function median(values){
    if(values.length===0)return 0;
    var s=values.slice().sort(function(a,b){return a-b;});
    var mid=Math.floor(s.length/2);
    return s.length%2===1?s[mid]:(s[mid-1]+s[mid])/2;
  }
  function statBlock(values){
    var n=values.length;
    if(n===0)return {mean:0,median:0,stddev:0,mad:0,cv:0,min:0,max:0,n:0};
    var sum=0,i;for(i=0;i<n;i++)sum+=values[i];
    var mean=sum/n;
    var variance=0;
    if(n>1){for(i=0;i<n;i++)variance+=(values[i]-mean)*(values[i]-mean);variance/=(n-1);}
    var med=median(values);
    var absdev=[];for(i=0;i<n;i++)absdev.push(Math.abs(values[i]-med));
    var min=values[0],max=values[0];
    for(i=0;i<n;i++){if(values[i]<min)min=values[i];if(values[i]>max)max=values[i];}
    var stddev=Math.sqrt(variance);
    return {mean:mean,median:med,stddev:stddev,mad:median(absdev),cv:mean!==0?stddev/Math.abs(mean):0,min:min,max:max,n:n};
  }
  // Mirrors report.ts groupKey: no harness.model, so a repeat that died before
  // reporting a model stays in its run's row.
  function resultGroupKey(r){
    return JSON.stringify([r.run_id,r.benchmark.suite,r.benchmark.task,r.benchmark.instruction,r.benchmark.content_sha,r.harness.name]);
  }
  // Mirrors report.ts hasValidReportResultProvenance: a result missing its cost
  // or completion would render NaN or throw while summarizing.
  var COST_FIELDS=['wall_clock_seconds','tokens_in','tokens_out','cache_read_tokens','cache_creation_tokens','cost_usd'];
  function validResult(r){
    if(!r||r.schema!=='metabench/result/v1'||!r.benchmark||!r.harness||!r.execution||!r.correctness||!r.run_cost)return false;
    if(!Number.isFinite(r.correctness.completion)||typeof r.run_cost.exit_reason!=='string')return false;
    for(var i=0;i<COST_FIELDS.length;i++){if(!Number.isFinite(r.run_cost[COST_FIELDS[i]]))return false;}
    return true;
  }
  function pick(list,fn){
    var out=[];
    for(var i=0;i<list.length;i++){var v=fn(list[i]);if(typeof v==='number'&&isFinite(v))out.push(v);}
    return out;
  }
  // Failure reasons live ON the report result (skipped_reason / agent_claim), not
  // in viewer config. Collect unique non-empty strings for matrix display.
  function failureReasonsFromRun(r){
    var out=[],seen={},i,add=function(v){
      if(typeof v!=='string')return;
      var t=v.trim();
      if(!t||seen[t])return;
      seen[t]=true;out.push(t);
    };
    if(r.correctness)add(r.correctness.skipped_reason);
    if(r.agent_claim){
      add(r.agent_claim.error);
      var errs=r.agent_claim.errors;
      if(Array.isArray(errs))for(i=0;i<errs.length;i++)add(errs[i]);
    }
    return out;
  }
  // Mirrors UNSCORED_EXIT_REASONS in src/results/aggregate.ts — repeats that are
  // not a measurement of coding ability and stay out of every stat block.
  var UNSCORED_EXIT_REASONS=['infra_error','model_refusal'];
  function summarizeGroup(runs){
    var scored=[],i,j;
    for(i=0;i<runs.length;i++){if(UNSCORED_EXIT_REASONS.indexOf(runs[i].run_cost.exit_reason)<0)scored.push(runs[i]);}
    var completeUsage=[];for(i=0;i<scored.length;i++){if(scored[i].run_cost.usage_complete!==false)completeUsage.push(scored[i]);}
    var head=scored[0]||runs[0];
    // Mirrors aggregate.ts: label the run with a repeat that reported its model.
    function withModel(a,b,fallback){for(var i=0;i<a.length;i++){if(a[i].harness.model)return a[i];}for(var j=0;j<b.length;j++){if(b[j].harness.model)return b[j];}return fallback;}
    var exitReasons={};
    for(i=0;i<runs.length;i++){var reason=runs[i].run_cost.exit_reason;exitReasons[reason]=(exitReasons[reason]||0)+1;}
    var allPassed=0;for(i=0;i<scored.length;i++){if(scored[i].correctness.completion===1)allPassed++;}
    var exec={isolated:head.execution.isolated};
    if(head.execution.network){exec.network_mode=head.execution.network.mode;exec.network_enforced=head.execution.network.enforced;}
    // Mirrors aggregate.ts summarize degradation flags.
    var proxyDenied=0,modelUnrecognized=false,noModelActivity=true;
    for(i=0;i<runs.length;i++){
      var rn=runs[i],denied=rn.execution.network&&rn.execution.network.proxy_denied;
      if(typeof denied==='number'&&denied>proxyDenied)proxyDenied=denied;
      if(rn.harness.model_unrecognized===true)modelUnrecognized=true;
      if(rn.run_cost.tokens_in!==0||rn.run_cost.tokens_out!==0||rn.correctness.completion!==0||rn.run_cost.exit_reason==='success')noModelActivity=false;
    }
    if(proxyDenied>0)exec.proxy_denied=proxyDenied;
    if(modelUnrecognized)exec.model_unrecognized=true;
    if(noModelActivity)exec.no_model_activity=true;
    var correctness={
      completion:statBlock(pick(scored,function(r){return r.correctness.completion;})),
      score:statBlock(pick(scored,function(r){return r.correctness.score;})),
      all_passed_count:allPassed
    };
    var failureReasons=[],seenFail={};
    for(i=0;i<runs.length;i++){
      var fr=failureReasonsFromRun(runs[i]);
      for(j=0;j<fr.length;j++){
        if(seenFail[fr[j]])continue;
        seenFail[fr[j]]=true;
        failureReasons.push(fr[j]);
      }
    }
    if(failureReasons.length)correctness.failure_reasons=failureReasons;
    var runCost={
      wall_clock_seconds:statBlock(pick(scored,function(r){return r.run_cost.wall_clock_seconds;})),
      tokens_in:statBlock(pick(completeUsage,function(r){return r.run_cost.tokens_in;})),
      tokens_out:statBlock(pick(completeUsage,function(r){return r.run_cost.tokens_out;})),
      cost_usd:statBlock(pick(scored,function(r){
        return r.run_cost.cost_usd_available===false?undefined:r.run_cost.cost_usd;
      })),
      computed_cost_usd:statBlock(pick(scored,computedRepeatCost)),
      exit_reasons:exitReasons
    };
    var models=modelSummaryFor(completeUsage);
    if(models.length)runCost.models=models;
    return {
      schema:'metabench/summary/v1',run_id:head.run_id,benchmark:head.benchmark,harness:withModel(scored,runs,head).harness,host:head.host,
      execution:exec,repeats:runs.length,scored_repeats:scored.length,correctness:correctness,
      run_cost:runCost
    };
  }
  function deriveEntries(results){
    var groups={},order=[];
    for(var i=0;i<results.length;i++){
      var key=resultGroupKey(results[i]);
      if(!groups[key]){groups[key]=[];order.push(key);}
      groups[key].push(results[i]);
    }
    var entries=[];
    for(var o=0;o<order.length;o++){
      var summary=summarizeGroup(groups[order[o]]);
      entries.push({suite:summary.benchmark.suite,task:summary.benchmark.task,harness:summary.harness.name,model:summary.harness.model||'<unknown>',summary:summary,source:order[o],runs:groups[order[o]]});
    }
    return entries;
  }

  // Mirrors src/results/consumption.ts — weekly/hourly planned vs actual at read time.
  var consumptionWindow='week';
  var loadedPlan=null;
  function utcHourKey(iso){
    var d=new Date(iso);
    if(Number.isNaN(d.getTime()))return null;
    return d.toISOString().slice(0,13)+':00:00.000Z';
  }
  function utcWeekKey(iso){
    var d=new Date(iso);
    if(Number.isNaN(d.getTime()))return null;
    var day=new Date(Date.UTC(d.getUTCFullYear(),d.getUTCMonth(),d.getUTCDate()));
    var dow=day.getUTCDay()||7;
    day.setUTCDate(day.getUTCDate()+4-dow);
    var isoYear=day.getUTCFullYear();
    var yearStart=new Date(Date.UTC(isoYear,0,1));
    var week=Math.ceil(((day.getTime()-yearStart.getTime())/86400000+1)/7);
    return isoYear+'-W'+String(week).padStart(2,'0');
  }
  function consumptionBucketKey(iso,window){
    return window==='hour'?utcHourKey(iso):utcWeekKey(iso);
  }
  function emptyConsumption(){
    return {repeats:0,tokens_in:0,tokens_out:0,cache_read_tokens:0,cache_creation_tokens:0,
      wall_clock_seconds:0,tokens_n:0,cost_usd:0,cost_usd_n:0,computed_cost_usd:0,computed_cost_usd_n:0};
  }
  function hasTokenRate(rate){
    return rate&&typeof rate.tokens_in==='number'&&typeof rate.tokens_out==='number'
      &&typeof rate.cache_read_tokens==='number'&&typeof rate.cache_creation_tokens==='number';
  }
  function addPlannedCell(totals,cell){
    totals.repeats+=cell.repeats||0;
    var rate=cell.rate;
    if(!rate)return;
    if(typeof rate.wall_clock_seconds==='number')totals.wall_clock_seconds+=rate.wall_clock_seconds*cell.repeats;
    if(hasTokenRate(rate)){
      totals.tokens_n+=cell.repeats;
      totals.tokens_in+=rate.tokens_in*cell.repeats;
      totals.tokens_out+=rate.tokens_out*cell.repeats;
      totals.cache_read_tokens+=rate.cache_read_tokens*cell.repeats;
      totals.cache_creation_tokens+=rate.cache_creation_tokens*cell.repeats;
      var computed=computedCostFor(cell.model,{tokens_in:rate.tokens_in,tokens_out:rate.tokens_out,
        cache_read_tokens:rate.cache_read_tokens,cache_creation_tokens:rate.cache_creation_tokens});
      if(typeof computed==='number'){
        totals.computed_cost_usd_n+=cell.repeats;
        totals.computed_cost_usd+=computed*cell.repeats;
      }
    }
    if(typeof rate.cost_usd==='number'){
      totals.cost_usd_n+=cell.repeats;
      totals.cost_usd+=rate.cost_usd*cell.repeats;
    }
  }
  function addActualRepeat(totals,result){
    totals.repeats+=1;
    totals.wall_clock_seconds+=result.run_cost.wall_clock_seconds||0;
    if(result.run_cost.usage_complete!==false){
      totals.tokens_n+=1;
      totals.tokens_in+=result.run_cost.tokens_in||0;
      totals.tokens_out+=result.run_cost.tokens_out||0;
      totals.cache_read_tokens+=result.run_cost.cache_read_tokens||0;
      totals.cache_creation_tokens+=result.run_cost.cache_creation_tokens||0;
      var computed=computedRepeatCost(result);
      if(typeof computed==='number'){
        totals.computed_cost_usd_n+=1;
        totals.computed_cost_usd+=computed;
      }
    }
    if(result.run_cost.cost_usd_available!==false){
      totals.cost_usd_n+=1;
      totals.cost_usd+=result.run_cost.cost_usd||0;
    }
  }
  function compareConsumption(results,plan,window){
    var planned=emptyConsumption();
    var actual=emptyConsumption();
    var buckets={};
    var keys=[];
    function ensure(key){
      if(!buckets[key]){buckets[key]={key:key,planned:emptyConsumption(),actual:emptyConsumption()};keys.push(key);}
      return buckets[key];
    }
    if(plan&&plan.cells){
      var cursor=Date.parse(plan.planned_start);
      if(Number.isNaN(cursor))cursor=0;
      for(var i=0;i<plan.cells.length;i++){
        var cell=plan.cells[i];
        addPlannedCell(planned,cell);
        var pkey=consumptionBucketKey(new Date(cursor).toISOString(),window);
        if(pkey)addPlannedCell(ensure(pkey).planned,cell);
        cursor+=Math.round(((cell.rate&&cell.rate.wall_clock_seconds)||0)*cell.repeats*1000);
      }
    }
    for(var r=0;r<results.length;r++){
      var result=results[r];
      if(!result||!result.run_cost||UNSCORED_EXIT_REASONS.indexOf(result.run_cost.exit_reason)>=0)continue;
      addActualRepeat(actual,result);
      var akey=consumptionBucketKey(result.timestamp,window);
      if(akey)addActualRepeat(ensure(akey).actual,result);
    }
    keys.sort();
    var ordered=[];
    for(var k=0;k<keys.length;k++){
      var bucket=buckets[keys[k]];
      if(bucket.planned.repeats>0||bucket.actual.repeats>0){
        bucket.usage=consumptionUsage(bucket.planned,bucket.actual);
        ordered.push(bucket);
      }
    }
    return {window:window,timezone:'UTC',planned_start:plan&&plan.planned_start,buckets:ordered,
      total:{planned:planned,actual:actual,usage:consumptionUsage(planned,actual)}};
  }
  function tokenTotal(t){
    return (t.tokens_in||0)+(t.tokens_out||0)+(t.cache_read_tokens||0)+(t.cache_creation_tokens||0);
  }
  function usageRatio(actual,planned,available){
    if(!available||planned===0)return undefined;
    return actual/planned;
  }
  function consumptionUsage(planned,actual){
    var usage={};
    var tokens=usageRatio(tokenTotal(actual),tokenTotal(planned),planned.tokens_n>0);
    var cost=planned.computed_cost_usd_n>0
      ?usageRatio(actual.computed_cost_usd,planned.computed_cost_usd,true)
      :usageRatio(actual.cost_usd,planned.cost_usd,planned.cost_usd_n>0);
    var wall=usageRatio(actual.wall_clock_seconds,planned.wall_clock_seconds,planned.repeats>0&&planned.wall_clock_seconds>0);
    var repeats=usageRatio(actual.repeats,planned.repeats,planned.repeats>0);
    if(typeof tokens==='number')usage.tokens=tokens;
    if(typeof cost==='number')usage.cost=cost;
    if(typeof wall==='number')usage.wall=wall;
    if(typeof repeats==='number')usage.repeats=repeats;
    return usage;
  }
  function preferredUsage(usage){
    if(!usage)return undefined;
    if(typeof usage.cost==='number')return usage.cost;
    if(typeof usage.tokens==='number')return usage.tokens;
    if(typeof usage.wall==='number')return usage.wall;
    if(typeof usage.repeats==='number')return usage.repeats;
    return undefined;
  }
  function formatUsageFraction(value){
    return typeof value==='number'?(value*100).toFixed(1)+'%':'-';
  }
  function consumptionMetric(t){
    if(t.computed_cost_usd_n>0)return {kind:'usd',value:t.computed_cost_usd};
    if(t.cost_usd_n>0)return {kind:'usd',value:t.cost_usd};
    if(t.tokens_n>0)return {kind:'tokens',value:t.tokens_in+t.tokens_out};
    if(t.repeats>0)return {kind:'wall',value:t.wall_clock_seconds};
    return {kind:'none',value:0};
  }
  function formatConsumptionMetric(t,kind){
    if(kind==='usd'){
      if(t.computed_cost_usd_n>0)return '$'+t.computed_cost_usd.toFixed(4);
      if(t.cost_usd_n>0)return '$'+t.cost_usd.toFixed(4);
      return '-';
    }
    if(kind==='tokens')return t.tokens_n>0?String(Math.round(t.tokens_in+t.tokens_out)):'-';
    if(kind==='wall')return t.repeats>0?t.wall_clock_seconds.toFixed(1)+'s':'-';
    return '-';
  }

  function esc(v){
    return String(v).replace(/&/g,'&amp;').replace(/</g,'&lt;')
      .replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;');
  }
  function statVal(stat){return stat&&stat.n>0?stat.mean:null;}
  function fmtNum(v,d){if(typeof d!=='number')d=1;return Number.isFinite(v)?v.toFixed(d):'-';}
  function fmtDate(v){var d=new Date(v);return Number.isNaN(d.getTime())?String(v):d.toLocaleString(undefined,{dateStyle:'medium',timeStyle:'short'});}
  function fmtAxis(v){
    if(!Number.isFinite(v))return '-';
    var a=Math.abs(v);
    if(a>=100)return v.toFixed(0);
    if(a>=10)return v.toFixed(1);
    if(a>=1)return v.toFixed(2);
    return v.toFixed(3);
  }
  function fmtCost(v){return '$'+fmtAxis(v);}
  function clamp(v,min,max){return Math.min(max,Math.max(min,v));}
  function niceMax(v){
    if(!Number.isFinite(v)||v<=0)return 1;
    var exp=Math.floor(Math.log(v)/Math.LN10);
    var base=Math.pow(10,exp);
    var n=v/base;
    var step=n<=1?1:n<=2?2:n<=5?5:10;
    return step*base;
  }
  // Mirrors cost.ts preferredCost: computed cost only when it priced every
  // repeat with complete usage, else a partial mean understates spend.
  function prefCost(s){
    var computed=s.run_cost.computed_cost_usd;
    return computed.n>0&&computed.n===s.run_cost.tokens_in.n?computed:s.run_cost.cost_usd;
  }
  function harnessLbl(e){return e.harness+' \\u00b7 '+e.model;}

  function chartPoint(e){
    var s=e.summary;
    var score=s.correctness.score.n>0?s.correctness.score.mean:undefined;
    var cost=statVal(prefCost(s));
    var p={suite:e.suite,task:e.task,harness:e.harness,model:e.model,
      cost_usd:cost===null?undefined:cost,completion:s.correctness.completion.mean,source:e.source};
    if(s.run_cost.models&&s.run_cost.models.length)p.models=s.run_cost.models;
    if(typeof score==='number')p.score=score;
    return p;
  }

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

  // Several runs of one task and harness/model (a re-run, or two reports loaded
  // together) share one matrix cell: pool their repeats rather than let the
  // last run overwrite the others.
  function poolCells(entries){
    var map={},out=[],i;
    for(i=0;i<entries.length;i++){
      var e=entries[i],key=JSON.stringify([e.suite,e.task,harnessLbl(e)]);
      if(!map[key]){map[key]={suite:e.suite,task:e.task,harness:e.harness,model:e.model,runs:[]};out.push(map[key]);}
      map[key].runs=map[key].runs.concat(e.runs);
    }
    for(i=0;i<out.length;i++)out[i].summary=summarizeGroup(out[i].runs);
    return out;
  }

  function summarizeHarnesses(entries){
    var out={};
    for(var i=0;i<entries.length;i++){
      var e=entries[i];
      var label=harnessLbl(e);
      if(!out[label])out[label]={count:0,completionTotal:0,fullPasses:0,costTotal:0,costCount:0,wallTotal:0};
      var s=out[label];
      var c=statVal(e.summary.correctness.completion);
      // An unmeasured cell (only infra_error / model_refusal repeats) is not a 0%.
      if(c===null)continue;
      var cost=statVal(prefCost(e.summary));
      s.count++;s.completionTotal+=c;
      s.fullPasses+=c>=1?1:0;
      if(cost!==null){s.costTotal+=cost;s.costCount++;}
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
    if(distinct(function(s){return s.execution.isolated;}).length>1)
      out.push('mixed isolation modes');
    if(distinct(function(s){return [s.execution.network_mode||'open',s.execution.network_enforced||false];}).length>1)
      out.push('mixed agent network policy (open vs restricted)');
    for(var i=0;i<list.length;i++){
      if(list[i].model==='<unknown>')
        out.push('model unknown for '+list[i].harness+' (pin --model / METABENCH_*_MODEL \\u2014 cost not computed)');
      if(prefCost(list[i].summary).n===0)
        out.push('cost unavailable for '+list[i].harness+' \\u00b7 '+list[i].model);
      // Mirrors report.ts executionWarnings.
      var x=list[i].summary.execution,lbl=list[i].harness+' \\u00b7 '+list[i].model+': ';
      if(x.proxy_denied)
        out.push(lbl+'egress denied '+x.proxy_denied+' request(s) \\u2014 the harness may have been crippled, not weak');
      if(x.model_unrecognized)
        out.push(lbl+'the harness did not recognise the pinned model and fell back');
      if(x.no_model_activity)
        out.push(lbl+'no repeat succeeded and no tokens reached a model \\u2014 the CLI likely never ran (check credentials); this is not a measurement');
    }
    // Pooled runs of one cell repeat the same per-row warning.
    return out.filter(function(w,j){return out.indexOf(w)===j;});
  }

  function renderHarnessCard(label,s){
    var avg=s.count>0?s.completionTotal/s.count:null;
    return ['<article class="sample-report-card">',
      '<div class="src-head"><span>',esc(label),'</span><span>',s.count,' rows</span></div>',
      '<h3>',avg===null?'-':fmtNum(avg*100,1)+'%','</h3>',
      '<div class="src-stats">',
        '<span><b>',s.fullPasses,'/',s.count,'</b> fully passed</span>',
        '<span><b>',s.costCount===0?'\\u2014':'$'+fmtNum(s.costTotal,4),'</b> ',
          s.costCount===0?'cost unavailable':'known cost','</span>',
        '<span><b>',s.count===0?'-':fmtNum(s.wallTotal,1)+'s','</b> wall time</span>',
      '</div>',
      '<div class="meter"><i style="width:',clamp((avg||0)*100,0,100).toFixed(1),'%"></i></div>',
    '</article>'].join('');
  }

  function compactFailureReason(fails){
    var all=fails.join(' ');
    if(/no JSON block found/i.test(all))return 'No JSON block found';
    var reason=String(fails[0]||'Unknown error')
      .replace(/^completion contract invalid:\\s*/i,'')
      .split(';')[0].replace(/\\s+/g,' ').trim();
    if(reason.length>80)reason=reason.slice(0,77)+'...';
    return reason.charAt(0).toUpperCase()+reason.slice(1);
  }

  function renderMatrixCell(entry){
    if(!entry)return '<td class="missing">-</td>';
    var s=entry.summary;
    var c=statVal(s.correctness.completion);
    var sc=statVal(s.correctness.score);
    var w=statVal(s.run_cost.wall_clock_seconds);
    var cost=statVal(prefCost(s));
    var tone=c===null?'missing':c>=1?'ok':c>0?'warn':'bad';
    var fails=s.correctness.failure_reasons||[];
    var failHtml=fails.length===0?'':[
      '<details class="harness-error"><summary><span>Harness error: ',esc(compactFailureReason(fails)),'</span></summary>',
      '<div class="harness-error__body">',
      fails.map(function(f){return '<p class="fail">'+esc(f)+'</p>';}).join(''),
      '</div></details>',
    ].join('');
    return ['<td class="',tone,'">',
      // A lone draw is not a point estimate: say n=1 rather than a bare mean.
      '<b>',c===null?'-':fmtNum(c*100,1)+'%'+(s.correctness.completion.n===1?' (n=1)':''),'</b>',
      sc===null?'':'<span>score '+fmtNum(sc,3)+'</span>',
      '<span>',cost===null?'\\u2014':'$'+fmtNum(cost,4),' / ',w===null?'-':fmtNum(w,1)+'s','</span>',
      failHtml,
    '</td>'].join('');
  }

  function renderMatrixRow(task,entries,harnesses){
    var byH={},cells=poolCells(entries);
    for(var i=0;i<cells.length;i++)byH[harnessLbl(cells[i])]=cells[i];
    var cells=[];
    for(var j=0;j<harnesses.length;j++)cells.push(renderMatrixCell(byH[harnesses[j]]));
    var warnings=comparabilityWarnings(entries);
    var warnHtml=warnings.length>0
      ?'<tr class="warn-row"><td colspan="'+(harnesses.length+1)+'" class="mute" style="padding:6px 16px;font-size:.66rem">\\u26a0 '+esc(warnings.join('; '))+'</td></tr>'
      :'';
    var descriptions=VIEWER_CONFIG.taskDescriptions||{};
    var description=descriptions[task];
    // Reasons are on the report results (shown in harness cells). Task expand is
    // only the optional human description of the benchmark itself.
    var taskCell=typeof description==='string'
      ?'<td class="task"><details><summary>'+esc(task)+'</summary><p>'+esc(description)+'</p></details></td>'
      :'<td class="task">'+esc(task)+'</td>';
    return warnHtml+'<tr>'+taskCell+cells.join('')+'</tr>';
  }

  function chartTicks(max,count){
    var out=[];
    for(var i=0;i<=count;i++)out.push(max*(i/count));
    return out;
  }

  function metricLabel(key,value,point){
    if(key==='completion')return fmtNum(value*100,1)+'% completion';
    return fmtAxis(value)+' score';
  }

  function chartHarnessLabel(point){
    var label=(point.harness||'harness')+' \\u00b7 '+(point.model||'<unknown>');
    return label.length>40?label.slice(0,37)+'...':label;
  }

  function chartLabelWidth(label){
    return Math.max(56,label.length*6.5+20);
  }

  function renderScatterChart(points,yKey,title,yLabel,toneClass,emptyLabel,fixedMaxY,yFmt){
    var valid=[];
    for(var i=0;i<points.length;i++){
      var p=points[i];
      var y=p[yKey];
      if(Number.isFinite(p.cost_usd)&&Number.isFinite(y))valid.push(p);
    }
    var head='<div class="chart-head"><h3>'+esc(title)+'</h3><div class="chart-actions"><span>'+valid.length+' point(s)</span>'+
      (valid.length?'<button class="chart-expand" type="button" aria-label="Enlarge '+esc(title)+' chart" aria-haspopup="dialog" aria-controls="chart-dialog">Enlarge</button>':'')+
      '</div></div>';
    if(valid.length===0){
      return '<article class="chart-panel">'+head+'<div class="chart-empty">'+esc(emptyLabel)+'</div></article>';
    }

    var maxCost=0;
    var maxMetric=0;
    for(var j=0;j<valid.length;j++){
      maxCost=Math.max(maxCost,valid[j].cost_usd);
      maxMetric=Math.max(maxMetric,valid[j][yKey]);
    }
    var xMax=niceMax(maxCost);
    var yMax=fixedMaxY?Math.max(fixedMaxY,niceMax(maxMetric)):niceMax(maxMetric);
    var w=720,h=340,left=64,right=22,top=28,bottom=58;
    var plotW=w-left-right;
    var plotH=h-top-bottom;
    var xTicks=chartTicks(xMax,4);
    var yTicks=chartTicks(yMax,4);
    var svg=['<svg class="scatter" viewBox="0 0 ',w,' ',h,'" role="img" aria-label="',esc(title),'">'];

    for(var xt=0;xt<xTicks.length;xt++){
      var xv=xTicks[xt];
      var x=left+(xv/xMax)*plotW;
      svg.push('<line class="chart-grid-line" x1="',x.toFixed(1),'" y1="',top,'" x2="',x.toFixed(1),'" y2="',top+plotH,'"></line>');
      svg.push('<text class="chart-tick" x="',x.toFixed(1),'" y="',h-bottom+22,'" text-anchor="middle">',esc(fmtCost(xv)),'</text>');
    }
    for(var yt=0;yt<yTicks.length;yt++){
      var yv=yTicks[yt];
      var y=top+plotH-(yv/yMax)*plotH;
      svg.push('<line class="chart-grid-line" x1="',left,'" y1="',y.toFixed(1),'" x2="',left+plotW,'" y2="',y.toFixed(1),'"></line>');
      svg.push('<text class="chart-tick" x="',left-10,'" y="',y.toFixed(1),'" text-anchor="end" dominant-baseline="middle">',esc((yFmt||fmtAxis)(yv)),'</text>');
    }
    svg.push('<line class="chart-axis" x1="',left,'" y1="',top+plotH,'" x2="',left+plotW,'" y2="',top+plotH,'"></line>');
    svg.push('<line class="chart-axis" x1="',left,'" y1="',top,'" x2="',left,'" y2="',top+plotH,'"></line>');
    svg.push('<text class="chart-axis-title" x="',left+plotW/2,'" y="',h-14,'" text-anchor="middle">cost usd</text>');
    svg.push('<text class="chart-axis-title" transform="translate(16 ',top+plotH/2,') rotate(-90)" text-anchor="middle">',esc(yLabel),'</text>');

    // ponytail: greedy placement fits small report charts; dense charts omit a pill before needing a layout library.
    var dots=[],tooltips=[],labelBoxes=[];
    for(var k=0;k<valid.length;k++){
      var point=valid[k];
      var metric=point[yKey];
      var px=left+(point.cost_usd/xMax)*plotW;
      var py=top+plotH-(metric/yMax)*plotH;
      var label=chartHarnessLabel(point);
      var labelW=Math.max(46,label.length*5.6+16);
      var labelH=17;
      var plotRight=left+plotW;
      var lx=px+11;
      if(lx+labelW>plotRight)lx=px-labelW-9;
      lx=clamp(lx,left+2,plotRight-labelW-2);
      var ly=null;
      for(var row=0;row<=valid.length;row++){
        var candidates=[py-labelH-9-row*(labelH+3),py+9+row*(labelH+3)];
        for(var c=0;c<candidates.length;c++){
          var candidate=candidates[c];
          if(candidate<top+2||candidate+labelH>top+plotH-2)continue;
          var overlaps=false;
          for(var b=0;b<labelBoxes.length;b++){
            var box=labelBoxes[b];
            if(lx<box.x+box.w+4&&lx+labelW+4>box.x&&candidate<box.y+box.h+3&&candidate+labelH+3>box.y){overlaps=true;break;}
          }
          if(!overlaps){ly=candidate;break;}
        }
        if(ly!==null)break;
      }
      var costLabel='cost $'+fmtNum(point.cost_usd,4);
      var benchmarkDetail='benchmark '+point.suite+'/'+point.task;
      var harnessDetail='harness '+String(point.harness||'harness');
      var modelDetail='model '+String(point.model||'<unknown>');
      var effort=VIEWER_CONFIG.modelEfforts&&VIEWER_CONFIG.modelEfforts[point.model];
      var effortDetail=effort?'effort '+effort:'';
      var tip=point.suite+'/'+point.task+' | '+point.harness+' \\u00b7 '+point.model+(effortDetail?' | '+effortDetail:'')+' | '+fmtCost(point.cost_usd)+' | '+metricLabel(yKey,metric,point);
      var tooltipW=Math.min(plotW-4,Math.max(132,chartLabelWidth(benchmarkDetail),chartLabelWidth(harnessDetail),chartLabelWidth(modelDetail),chartLabelWidth(effortDetail),chartLabelWidth(costLabel)));
      var tooltipH=effortDetail?88:72;
      var tooltipX=px+11;
      if(tooltipX+tooltipW>plotRight)tooltipX=px-tooltipW-9;
      tooltipX=clamp(tooltipX,left+2,plotRight-tooltipW-2);
      var tooltipY=py-tooltipH-11;
      if(tooltipY<top+2)tooltipY=py+12;
      tooltipY=clamp(tooltipY,top+2,top+plotH-tooltipH-2);
      var effortLine=effortDetail?'<text class="chart-label-text" x="10" y="64">'+esc(effortDetail)+'</text>':'';
      var costY=effortDetail?80:64;
      // Tooltip grows out of the dot: scale origin is the dot relative to the tooltip's own top-left.
      var ox=(px-tooltipX).toFixed(1);
      var oy=(py-tooltipY).toFixed(1);
      var pill='';
      if(ly!==null){
        labelBoxes.push({x:lx,y:ly,w:labelW,h:labelH});
        pill='<g class="chart-label" transform="translate('+lx.toFixed(1)+' '+ly.toFixed(1)+')"><rect class="chart-label-pill" width="'+labelW.toFixed(1)+'" height="'+labelH+'" rx="8"></rect><text class="chart-label-text" x="'+(labelW/2).toFixed(1)+'" y="12" text-anchor="middle">'+esc(label)+'</text></g>';
      }
      var tooltipKey='p'+k;
      dots.push('<g class="chart-point" onpointerenter="this.ownerSVGElement.querySelector(\\'[data-tooltip=',tooltipKey,']\\').classList.add(\\'active\\')" onpointerleave="this.ownerSVGElement.querySelector(\\'[data-tooltip=',tooltipKey,']\\').classList.remove(\\'active\\')">',pill,'<circle class="chart-hit" cx="',px.toFixed(1),'" cy="',py.toFixed(1),'" r="14"></circle><circle class="chart-dot ',toneClass,'" cx="',px.toFixed(1),'" cy="',py.toFixed(1),'" r="5"><title>',esc(tip),'</title></circle></g>');
      tooltips.push('<g class="chart-tooltip" data-tooltip="',tooltipKey,'" aria-hidden="true" transform="translate(',tooltipX.toFixed(1),' ',tooltipY.toFixed(1),')"><g class="chart-tooltip-scale" style="transform-origin:',ox,'px ',oy,'px"><rect class="chart-label-pill chart-tooltip-pill" width="',tooltipW.toFixed(1),'" height="',tooltipH,'" rx="6"></rect><text class="chart-label-text" x="10" y="16">',esc(benchmarkDetail),'</text><text class="chart-label-text" x="10" y="32">',esc(harnessDetail),'</text><text class="chart-label-text" x="10" y="48">',esc(modelDetail),'</text>',effortLine,'<text class="chart-label-text chart-tooltip-cost" x="10" y="',costY,'">',esc(costLabel),'</text></g></g>');
    }
    svg.push(dots.join(''),tooltips.join(''));
    svg.push('</svg>');

    return ['<article class="chart-panel" data-chart-popup data-chart-title="',esc(title),'">',head,
      '<div class="chart-frame">',svg.join(''),
        '<div class="chart-caption"><span>x axis <b>cost</b></span><span>y axis <b>',esc(yLabel),'</b></span></div>',
      '</div>',
    '</article>'].join('');
  }

  function renderConsumptionSection(results,plan){
    if((!results||!results.length)&&!plan)return '';
    var report=compareConsumption(results||[],plan,consumptionWindow);
    var kind='none';
    var i;
    for(i=0;i<report.buckets.length;i++){
      var pk=consumptionMetric(report.buckets[i].planned).kind;
      var ak=consumptionMetric(report.buckets[i].actual).kind;
      if(pk==='usd'||ak==='usd'){kind='usd';break;}
      if(pk==='tokens'||ak==='tokens')kind=kind==='none'?'tokens':kind;
      else if((pk==='wall'||ak==='wall')&&kind==='none')kind='wall';
    }
    if(kind==='none')kind='usd';
    var max=0;
    for(i=0;i<report.buckets.length;i++){
      max=Math.max(max,consumptionMetric(report.buckets[i].planned).value,consumptionMetric(report.buckets[i].actual).value);
    }
    if(max<=0)max=1;
    var rows=[];
    for(i=0;i<report.buckets.length;i++){
      var b=report.buckets[i];
      var p=consumptionMetric(b.planned);
      var a=consumptionMetric(b.actual);
      rows.push('<div class="cons-row"><span class="cons-key">'+esc(b.key)+'</span><div class="cons-bars">'
        +'<div class="cons-bar cons-bar--planned" style="width:'+((p.value/max)*100).toFixed(1)+'%"></div>'
        +'<div class="cons-bar cons-bar--actual" style="width:'+((a.value/max)*100).toFixed(1)+'%"></div>'
        +'</div><span class="cons-vals">'+esc(formatConsumptionMetric(b.planned,kind))
        +' / '+esc(formatConsumptionMetric(b.actual,kind))
        +' · '+esc(formatUsageFraction(preferredUsage(b.usage)))+'</span></div>');
    }
    if(rows.length===0){
      rows.push('<div class="cons-row"><span class="cons-key">TOTAL</span><div class="cons-bars"></div><span class="cons-vals">'
        +esc(formatConsumptionMetric(report.total.planned,kind))+' / '+esc(formatConsumptionMetric(report.total.actual,kind))
        +' · '+esc(formatUsageFraction(preferredUsage(report.total.usage)))+'</span></div>');
    }
    var weekPressed=consumptionWindow==='week'?'true':'false';
    var hourPressed=consumptionWindow==='hour'?'true':'false';
    var secNo=results&&results.length?'04':'01';
    return '<section>'+
      '<div class="sec-head"><div><span class="kicker">spend</span><h2>Planned vs actual</h2></div>'+
        '<div class="cons-toolbar">'+
          '<button type="button" class="cons-toggle" data-cons-window="week" aria-pressed="'+weekPressed+'">Weekly</button>'+
          '<button type="button" class="cons-toggle" data-cons-window="hour" aria-pressed="'+hourPressed+'">Hourly</button>'+
        '</div><div class="sec-no">'+secNo+'</div></div>'+
      '<div class="report-panel">'+
        '<div class="report-title"><span class="rt-k">UTC '+esc(consumptionWindow)+' buckets</span>'+
          '<span class="cons-legend"><span><i class="cons-swatch cons-swatch--planned"></i>planned</span>'+
          '<span><i class="cons-swatch cons-swatch--actual"></i>actual</span></span></div>'+
        rows.join('')+
      '</div></section>';
  }
  function bindConsumptionToggles(){
    var btns=reportBody.querySelectorAll('[data-cons-window]');
    for(var i=0;i<btns.length;i++){
      btns[i].addEventListener('click',function(ev){
        var w=ev.currentTarget.getAttribute('data-cons-window');
        if(w==='week'||w==='hour'){consumptionWindow=w;renderMerged();}
      });
    }
  }

  function renderReport(entries,charts,generatedAt,results){
    var tasks=groupTasks(entries);
    var harnesses=[];
    var seen={};
    for(var i=0;i<entries.length;i++){
      var lbl=harnessLbl(entries[i]);
      if(!seen[lbl]){seen[lbl]=true;harnesses.push(lbl);}
    }
    harnesses.sort();
    // The overview cards count the same pooled cells the matrix shows.
    var hs=summarizeHarnesses(poolCells(entries));
    var hasScore=charts.cost_vs_score.length>0;

    document.getElementById('hero-summary').textContent=
      entries.length+' summaries across '+tasks.length+' task(s)';
    document.getElementById('hero-harnesses').textContent=harnesses.length;
    document.getElementById('hero-tasks').textContent=tasks.length;
    document.getElementById('hero-summaries').textContent=entries.length;
    if(generatedAt){
      document.getElementById('hero-generated').textContent=fmtDate(generatedAt);
    }

    var html='';
    if(entries.length===0 && !loadedPlan){
      html='<section><div class="report-panel empty"><span class="kicker">empty</span><h2>No summaries found</h2></div></section>';
    }else if(entries.length>0){
      var cards=[];
      for(var h=0;h<hs.length;h++)cards.push(renderHarnessCard(hs[h].label,hs[h].stats));
      html+='<section>'+
        '<div class="sec-head"><div><span class="kicker">aggregate</span><h2>Harness overview</h2></div><div class="sec-no">01</div></div>'+
        '<div class="summary-grid">'+cards.join('\\n')+'</div>'+
      '</section>';

      var rows=[];
      for(var r=0;r<tasks.length;r++){
        rows.push(renderMatrixRow(tasks[r].key,tasks[r].entries,harnesses));
      }
      var ths=harnesses.map(function(h){return '<th>'+esc(h)+'</th>';}).join('');
      html+='<section>'+
        '<div class="sec-head"><div><span class="kicker">matrix</span><h2>Task by harness</h2></div><div class="sec-no">02</div></div>'+
        '<div class="report-panel">'+
          '<div class="report-title"><span class="rt-k">completion, '+(hasScore?'score, ':'')+'cost, wall time</span><span class="rt-v">'+tasks.length+' task(s)</span></div>'+
          '<div class="report-table-wrap">'+
            '<table class="report-table report-table--matrix">'+
              '<thead><tr><th>Task</th>'+ths+'</tr></thead>'+
              '<tbody>'+rows.join('\\n')+'</tbody>'+
            '</table>'+
          '</div>'+
        '</div>'+
      '</section>';

      html+='<section>'+
        '<div class="sec-head"><div><span class="kicker">charts</span><h2>Cost tradeoffs</h2></div><div class="sec-no">03</div></div>'+
        '<div class="chart-grid">'+
          renderScatterChart(charts.cost_vs_completion,'completion','Cost vs completion','completion %','chart-dot--completion','No completion rows in this report.',1,function(v){return Math.round(v*100)+'%';})+
          (hasScore?renderScatterChart(charts.cost_vs_score,'score','Cost vs score','score','chart-dot--score','No score-bearing rows in this report.'):'')+
        '</div>'+
      '</section>';

    }
    html+=renderConsumptionSection(results,loadedPlan);

    reportBody.innerHTML=html;
    emptyState.hidden=true;
    viewerBar.hidden=false;
    bindConsumptionToggles();
  }

  reportBody.addEventListener('click',function(e){
    var panel=e.target.closest&&e.target.closest('[data-chart-popup]');
    if(!panel)return;
    var frame=panel.querySelector('.chart-frame').cloneNode(true);
    var active=frame.querySelectorAll('.chart-tooltip.active');
    for(var i=0;i<active.length;i++)active[i].classList.remove('active');
    chartDialogTitle.textContent=panel.getAttribute('data-chart-title');
    chartDialogBody.replaceChildren(frame);
    chartDialog.showModal();
  });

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
    var results=[];
    for(var i=0;i<reports.length;i++){
      var r=reports[i];
      if(!r||r.schema!=='metabench/report/v1'||!r.results)continue;
      for(var j=0;j<r.results.length;j++){
        var res=r.results[j];
        if(!validResult(res))continue;
        var key=resultGroupKey(res)+' '+res.repeat_index;
        if(!seen[key]){seen[key]=true;results.push(res);}
      }
    }
    var entries=deriveEntries(results);
    var points=[];
    for(var k=0;k<entries.length;k++)points.push(chartPoint(entries[k]));
    return{
      entries:entries,
      results:results,
      charts:{
        cost_vs_completion:points,
        cost_vs_score:points.filter(function(p){return typeof p.score==='number';})
      },
      generated_at:new Date().toISOString()
    };
  }

  function addReport(report){
    if(!report||report.schema!=='metabench/report/v1'||!report.results){
      console.warn('Skipping report with wrong or missing schema');
      return false;
    }
    loadedReports.push(report);
    renderMerged();
    updateViewerBar();
    return true;
  }

  function renderMerged(){
    if(loadedReports.length===0){
      if(loadedPlan){
        renderReport([],{cost_vs_completion:[],cost_vs_score:[]},loadedPlan.generated_at,[]);
        return;
      }
      showEmpty();
      return;
    }
    var merged=mergeReports(loadedReports);
    var genAt=loadedReports.length===1?loadedReports[0].generated_at:merged.generated_at;
    renderReport(merged.entries,merged.charts,genAt,merged.results);
  }

  function updateViewerBar(){
    if(EMBEDDED||loadedReports.length===0){
      viewerBar.hidden=true;
      viewerBar.innerHTML='';
      return;
    }
    viewerBar.hidden=false;
    var items=[];
    items.push('<span class="vb-count">'+loadedReports.length+' report(s) loaded</span>');
    for(var i=0;i<loadedReports.length;i++){
      var name=loadedReports[i].generated_at?fmtDate(loadedReports[i].generated_at):('report '+(i+1));
      items.push('<span class="vb-file">'+esc(name)+'</span>');
    }
    items.push('<span class="vb-spacer"></span>');
    if(!EMBEDDED){
      items.push('<button class="vb-add" type="button" id="vb-add-btn">+ Add more</button>');
      items.push('<button class="vb-clear" type="button" id="vb-clear-btn">Clear</button>');
    }
    viewerBar.innerHTML=items.join('');
    if(!EMBEDDED){
      document.getElementById('vb-add-btn').addEventListener('click',function(){
        document.getElementById('file-input').click();
      });
      document.getElementById('vb-clear-btn').addEventListener('click',function(){
        loadedReports=[];
        loadedPlan=null;
        showEmpty();
        updateViewerBar();
      });
    }
  }

  async function loadFromUrl(url){
    var res=await fetch(url);
    if(!res.ok)throw new Error('Failed to fetch '+url+': '+res.status);
    return res.json();
  }
  async function loadFromFile(file){
    var text=await file.text();
    return JSON.parse(text);
  }

  function addPayload(obj){
    if(obj&&obj.schema==='metabench/plan/v1'){
      loadedPlan=obj;
      renderMerged();
      updateViewerBar();
      return true;
    }
    return addReport(obj);
  }

  document.getElementById('file-input').addEventListener('change',async function(e){
    for(var i=0;i<e.target.files.length;i++){
      try{
        var r=await loadFromFile(e.target.files[i]);
        addPayload(r);
      }catch(err){
        console.error('Failed to load '+e.target.files[i].name+':',err);
      }
    }
    e.target.value='';
  });

  document.getElementById('pick-btn').addEventListener('click',function(){
    document.getElementById('file-input').click();
  });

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
          addPayload(r);
        }catch(err){
          console.error('Failed to load '+f.name+':',err);
        }
      }
    }
  });

  async function init(){
    var planEl=document.getElementById('embedded-plan');
    if(planEl&&planEl.textContent){
      try{loadedPlan=JSON.parse(planEl.textContent);}catch(e){console.error('Failed to parse embedded plan:',e);}
    }
    var embedded=document.getElementById('embedded-report');
    if(embedded&&embedded.textContent){
      try{
        var er=JSON.parse(embedded.textContent);
        addReport(er);
      }catch(e){
        console.error('Failed to parse embedded report:',e);
      }
    }
    var params=new URLSearchParams(location.search);
    var srcs=params.getAll('src');
    if(srcs.length>0){
      for(var i=0;i<srcs.length;i++){
        try{
          var r=await loadFromUrl(srcs[i]);
          addPayload(r);
        }catch(e){
          console.error('Failed to load '+srcs[i]+':',e);
        }
      }
    }
    if(loadedReports.length===0&&location.protocol!=='file:'){
      try{
        var r2=await loadFromUrl('report.json');
        addReport(r2);
      }catch(e){
      }
    }
    if(!loadedPlan&&location.protocol!=='file:'){
      try{
        var p2=await loadFromUrl('plan.json');
        if(p2&&p2.schema==='metabench/plan/v1'){
          loadedPlan=p2;
          if(loadedReports.length>0||loadedPlan)renderMerged();
        }
      }catch(e){
      }
    }
    if(loadedReports.length===0&&!loadedPlan){
      showEmpty();
    }else if(loadedReports.length===0&&loadedPlan){
      renderMerged();
    }
  }

  init();
})();`;
