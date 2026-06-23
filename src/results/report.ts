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
  correctness: number;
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
    cost_vs_correctness: ReportChartPoint[];
    cost_vs_score: ReportChartPoint[];
  };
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
  const points = entries.map(chartPoint);
  return {
    schema: "metabench/report/v1",
    generated_at: new Date().toISOString(),
    entries,
    charts: {
      cost_vs_correctness: points,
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
    md += "| Harness · Model | Repeats | Correctness | Throughput ratio | Wallclock ratio | Cost ($) | Wall (s) |\n";
    md += "|---|---:|---:|---:|---:|---:|---:|\n";
    const rows = [...list].sort((a, b) => `${a.harness}/${a.model}`.localeCompare(`${b.harness}/${b.model}`));
    for (const e of rows) {
      const s = e.summary;
      const c = s.correctness.pass_rate;
      const t = s.performance.throughput_ratio;
      const w = s.performance.wallclock_ratio;
      // Prefer the independently-computed cost (comparable across harnesses);
      // fall back to the harness-reported figure when no model was priced.
      const cost = preferredCost(s);
      const wall = s.run_cost.wall_clock_seconds;
      md += `| ${e.harness} · ${e.model} | ${s.repeats} | ${fmt(c)} | ${fmt(t)} | ${fmt(w)} | ${fmt(cost, 4)} | ${fmt(wall, 1)} |\n`;
    }
    md += "\n";
  }
  return md;
}

function renderChartTables(report: Report): string {
  let md = "## Chart data\n\n";
  md += "### Cost vs correctness\n\n";
  md += "| Task | Harness · Model | Cost ($) | Correctness (%) | Completion (%) |\n";
  md += "|---|---|---:|---:|---:|\n";
  for (const p of report.charts.cost_vs_correctness) {
    md += `| ${p.suite}/${p.task} | ${p.harness} · ${p.model} | ${p.cost_usd.toFixed(4)} | ${p.correctness.toFixed(1)} | ${p.completion.toFixed(1)} |\n`;
  }
  md += "\n### Cost vs score\n\n";
  if (report.charts.cost_vs_score.length === 0) {
    md += "No score-bearing summaries found.\n\n";
    return md;
  }
  md += "| Task | Harness · Model | Cost ($) | Score | Label |\n";
  md += "|---|---|---:|---:|---|\n";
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
    correctness: s.correctness.pass_rate.mean * 100,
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
  if (distinct((s) => s.host.cpu).size > 1) {
    out.push("different host CPUs — throughput/wall-clock not comparable");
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
  const noisy = list.filter(
    (e) => e.summary.performance.agent_unreliable_count > 0 || e.summary.performance.throughput_ratio.cv > 0.15,
  );
  for (const e of noisy) {
    out.push(`noisy perf for ${e.harness} · ${e.model} (high run-to-run variance — pin CPUs / raise METABENCH_PERF_SAMPLES)`);
  }
  return out;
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
