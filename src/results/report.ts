import { readFile, readdir, writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { summarize, type RunSummary } from "./aggregate.js";
import type { RunResult } from "./schema.js";
import {
  buildReport as buildReportFromViewer,
  renderViewerHtml,
  type ReportEntry,
  type ReportChartPoint,
  type Report,
} from "./viewer.js";

export type { ReportEntry, ReportChartPoint, Report };
export { renderViewerHtml };
export const buildReport = buildReportFromViewer;

export async function loadSummaries(roots: string[]): Promise<ReportEntry[]> {
  const out: ReportEntry[] = [];
  for (const root of roots) {
    await collect(root, out);
  }
  return out;
}

export async function loadReportSources(roots: string[]): Promise<ReportEntry[]> {
  const out: ReportEntry[] = [];
  const results: Array<{ path: string; result: RunResult }> = [];
  for (const root of roots) {
    if (root.endsWith("report.json")) {
      try {
        const raw = await readFile(root, "utf8");
        const report = JSON.parse(raw) as Report;
        if (report.schema === "metabench/report/v1" && Array.isArray(report.entries)) {
          out.push(...report.entries);
        }
      } catch {
      }
      continue;
    }
    await collect(root, out, results);
  }
  out.push(...entriesForResults(results));
  return out;
}

async function collect(
  root: string,
  out: ReportEntry[],
  results: Array<{ path: string; result: RunResult }> = [],
): Promise<void> {
  if (root.endsWith("summary.json")) {
    try {
      await pushSummary(root, out);
    } catch {
    }
    return;
  }
  if (root.endsWith("result.json")) {
    try {
      await pushResult(root, results);
    } catch {
    }
    return;
  }
  let entries: import("node:fs").Dirent[];
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return;
  }
  const summary = entries.find((entry) => entry.isFile() && entry.name === "summary.json");
  if (summary) {
    try {
      await pushSummary(join(root, summary.name), out);
    } catch {
    }
    return;
  }
  for (const entry of entries) {
    const full = join(root, entry.name);
    if (entry.isDirectory()) {
      await collect(full, out, results);
    } else if (entry.isFile() && entry.name === "summary.json") {
      try {
        await pushSummary(full, out);
      } catch {
      }
    } else if (entry.isFile() && entry.name === "result.json") {
      try {
        await pushResult(full, results);
      } catch {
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

async function pushResult(path: string, out: Array<{ path: string; result: RunResult }>): Promise<void> {
  const raw = await readFile(path, "utf8");
  const result = JSON.parse(raw) as RunResult;
  if (result.schema !== "metabench/result/v1") return;
  out.push({ path, result });
}

function entriesForResults(results: Array<{ path: string; result: RunResult }>): ReportEntry[] {
  const groups = new Map<string, Array<{ path: string; result: RunResult }>>();
  for (const item of results) {
    const r = item.result;
    const key = JSON.stringify([
      r.run_id,
      r.benchmark.suite,
      r.benchmark.task,
      r.benchmark.instruction,
      r.benchmark.content_sha,
      r.harness.name,
      r.harness.model ?? "",
    ]);
    const group = groups.get(key) ?? [];
    group.push(item);
    groups.set(key, group);
  }

  return [...groups.values()].map((group) => {
    const summary = summarize(group.map((item) => item.result));
    return {
      suite: summary.benchmark.suite,
      task: summary.benchmark.task,
      harness: summary.harness.name,
      model: summary.harness.model ?? "<unknown>",
      summary,
      source: group[0]!.path,
    };
  });
}

export function comparabilityWarnings(list: ReportEntry[]): string[] {
  const out: string[] = [];
  const distinct = <T>(fn: (s: RunSummary) => T): Set<string> =>
    new Set(list.map((e) => JSON.stringify(fn(e.summary))));

  if (distinct((s) => s.benchmark.content_sha).size > 1) {
    out.push("benchmark content differs (content_sha) — different task versions");
  }
  if (distinct((s) => s.execution.isolated).size > 1) {
    out.push("mixed isolation modes");
  }
  if (distinct((s) => [s.execution.network_mode ?? "open", s.execution.network_enforced ?? false]).size > 1) {
    out.push("mixed agent network policy (open vs airtight)");
  }
  for (const e of list.filter((x) => x.model === "<unknown>")) {
    out.push(`model unknown for ${e.harness} (pin --model / METABENCH_*_MODEL — cost not computed)`);
  }
  return out;
}

export async function writeReport(outDir: string, report: Report): Promise<void> {
  await mkdir(outDir, { recursive: true });
  await writeFile(join(outDir, "report.json"), JSON.stringify(report, null, 2) + "\n", "utf8");
}
