import { readFile, readdir, writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { RunSummary, StatBlock } from "./aggregate.js";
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
      }
      continue;
    }
    await collect(root, out);
  }
  return out;
}

async function collect(root: string, out: ReportEntry[]): Promise<void> {
  if (root.endsWith("summary.json")) {
    try {
      await pushSummary(root, out);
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
  for (const entry of entries) {
    const full = join(root, entry.name);
    if (entry.isDirectory()) {
      await collect(full, out);
    } else if (entry.isFile() && entry.name === "summary.json") {
      try {
        await pushSummary(full, out);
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
      const cost = preferredCost(s);
      const wall = s.run_cost.wall_clock_seconds;
      md += `| ${e.harness} · ${e.model} | ${s.repeats} | ${fmt(completion, 1)} | ${fmt(score)} | ${fmt(cost, 4)} | ${fmt(wall, 1)} |\n`;
    }
    md += "\n";
  }
  return md;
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

function preferredCost(summary: RunSummary): StatBlock {
  return summary.run_cost.computed_cost_usd.n > 0
    ? summary.run_cost.computed_cost_usd
    : summary.run_cost.cost_usd;
}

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
