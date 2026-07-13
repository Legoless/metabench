import { test } from "node:test";
import assert from "node:assert/strict";
import { buildReport, renderViewerHtml } from "../results/viewer.js";

test("embedded mode injects the embedded-config marker; standalone does not", () => {
  const report = buildReport([]);
  const standalone = renderViewerHtml(report, { asOf: "", rules: [] });
  const embedded = renderViewerHtml(report, { asOf: "", rules: [] }, { embedded: true });
  assert.ok(!standalone.includes('id="embedded-config"'), "standalone must not inject the embedded-config tag");
  assert.ok(embedded.includes('id="embedded-config"'), "embedded must inject the embedded-config tag");
  assert.ok(embedded.includes('{"embedded":true}'), "embedded config payload present");
});

test("viewer script guards the Add more / Clear controls behind the EMBEDDED flag", () => {
  const html = renderViewerHtml(buildReport([]), { asOf: "", rules: [] }, { embedded: true });
  assert.ok(html.includes("var EMBEDDED="), "EMBEDDED flag is defined in the client script");
  assert.ok(html.includes("if(!EMBEDDED){"), "the Add more / Clear controls are guarded by EMBEDDED");
});

test("viewer formats report timestamps for display", () => {
  const html = renderViewerHtml(buildReport([]), { asOf: "", rules: [] });
  assert.ok(html.includes("function fmtDate("), "viewer defines a display-date formatter");
  assert.ok(html.includes("textContent=fmtDate(generatedAt)"), "generated timestamp uses the formatter");
  assert.ok(html.includes("fmtDate(loadedReports[i].generated_at)"), "standalone report chips use the formatter");
});

test("embedded mode hides the reports-loaded bar", () => {
  const html = renderViewerHtml(buildReport([]), { asOf: "", rules: [] }, { embedded: true });
  assert.ok(html.includes("if(EMBEDDED||loadedReports.length===0)"), "embedded viewer hides the loader bar");
});

test("viewer only renders the score chart when score points exist", () => {
  const html = renderViewerHtml(buildReport([]), { asOf: "", rules: [] });
  assert.ok(
    html.includes("(hasScore?renderScatterChart(charts.cost_vs_score"),
    "score chart rendering is guarded by score availability",
  );
});

test("chart points show cost immediately on hover", () => {
  const html = renderViewerHtml(buildReport([]), { asOf: "", rules: [] });
  assert.ok(html.includes(".chart-point:hover .chart-tooltip{opacity:1}"), "hover reveals the tooltip");
  assert.ok(html.includes("var costLabel='cost $'"), "tooltip displays the point cost");
  assert.ok(html.includes("var harnessDetail='harness '"), "tooltip displays the harness");
  assert.ok(html.includes("var modelDetail='model '"), "tooltip displays the model");
});
