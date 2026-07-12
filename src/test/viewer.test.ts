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
