export { buildReport, renderViewerHtml, type Report, type ReportEntry } from "../../src/results/viewer";
export type { RunResult } from "../../src/results/schema";
export { UNSCORED_EXIT_REASONS } from "../../src/results/aggregate";

export function openReportViewerHtml(html: string) {
  const blob = new Blob([html], { type: "text/html" });
  const url = URL.createObjectURL(blob);
  window.open(url, "_blank");
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}
