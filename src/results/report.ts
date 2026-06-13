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

export interface Report {
  schema: "metabench/report/v1";
  generated_at: string;
  entries: ReportEntry[];
}

export async function loadSummaries(roots: string[]): Promise<ReportEntry[]> {
  const out: ReportEntry[] = [];
  for (const root of roots) {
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
  return {
    schema: "metabench/report/v1",
    generated_at: new Date().toISOString(),
    entries,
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

  for (const [task, list] of [...tasks.entries()].sort()) {
    md += `## ${task}\n\n`;
    md += "| Harness · Model | Repeats | Correctness | Throughput ratio | Wallclock ratio | Cost ($) | Wall (s) |\n";
    md += "|---|---:|---:|---:|---:|---:|---:|\n";
    const rows = [...list].sort((a, b) => `${a.harness}/${a.model}`.localeCompare(`${b.harness}/${b.model}`));
    for (const e of rows) {
      const s = e.summary;
      const c = s.correctness.pass_rate;
      const t = s.performance.throughput_ratio;
      const w = s.performance.wallclock_ratio;
      const cost = s.run_cost.cost_usd;
      const wall = s.run_cost.wall_clock_seconds;
      md += `| ${e.harness} · ${e.model} | ${s.repeats} | ${fmt(c)} | ${fmt(t)} | ${fmt(w)} | ${fmt(cost, 4)} | ${fmt(wall, 1)} |\n`;
    }
    md += "\n";
  }
  return md;
}

function fmt(stat: StatBlock, digits = 3): string {
  if (stat.n === 0) return "—";
  if (stat.n === 1 || stat.stddev === 0) return stat.mean.toFixed(digits);
  return `${stat.mean.toFixed(digits)} ± ${stat.stddev.toFixed(digits)}`;
}

export async function writeReport(outDir: string, report: Report, markdown: string): Promise<void> {
  await mkdir(outDir, { recursive: true });
  await writeFile(join(outDir, "report.json"), JSON.stringify(report, null, 2) + "\n", "utf8");
  await writeFile(join(outDir, "report.md"), markdown, "utf8");
}

