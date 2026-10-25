import { readFile, readdir, mkdir } from "node:fs/promises";
import type { Dirent } from "node:fs";
import { basename, dirname, join } from "node:path";
import { summarize, type RunSummary } from "./aggregate.js";
import { joinRunAndJudge, readJudgeArtifact, readRunArtifact, writeJsonAtomic } from "./writer.js";
import type { PriceRule } from "./pricing.js";
import { HarnessExecutionSettingsSchema, HarnessPluginProvenanceSchema, RunCostSchema, type RunResult } from "./schema.js";
import {
  buildReport as buildReportFromViewer,
  renderViewerHtml,
  type ReportEntry,
  type Report,
} from "./viewer.js";

export type { ReportEntry, Report };
export { renderViewerHtml };
export const buildReport = buildReportFromViewer;

// Read pre-aggregated summary.json files (used for summary inspection/tests).
// The report itself is built from raw results, not summaries.
export async function loadSummaries(roots: string[]): Promise<ReportEntry[]> {
  const out: ReportEntry[] = [];
  for (const root of roots) {
    await collectSummaries(root, out);
  }
  return out;
}

// Raw per-repeat results, deduped, from report.json (its `results` array) or
// sibling run.json + judge.json pairs. Summaries are pre-aggregated and cannot
// yield raw repeats, so they are not a source here.
export async function loadReportSources(roots: string[]): Promise<RunResult[]> {
  const out: RunResult[] = [];
  for (const root of roots) {
    await collectRaw(root, out);
  }
  return dedupeResults(out);
}

// Group raw results by benchmark/harness/model and derive each group's summary
// (correctness + cost; cost is priced from raw tokens here, not read off the
// results). This is the read-time aggregation the persisted report avoids.
export function deriveEntries(results: RunResult[], priceRules: PriceRule[] = []): ReportEntry[] {
  const groups = new Map<string, RunResult[]>();
  for (const r of results) {
    const key = groupKey(r);
    const group = groups.get(key) ?? [];
    group.push(r);
    groups.set(key, group);
  }
  return [...groups.values()].map((group) => {
    const summary = summarize(group, priceRules);
    return {
      suite: summary.benchmark.suite,
      task: summary.benchmark.task,
      harness: summary.harness.name,
      model: summary.harness.model ?? "<unknown>",
      summary,
      source: groupKey(group[0]!),
    };
  });
}

// No harness.model: a run_id is one harness x benchmark, and a repeat that died
// before the adapter reported a model (infra_error) must stay in its run's row
// rather than split off into a phantom "<unknown>" one.
function groupKey(r: RunResult): string {
  return JSON.stringify([
    r.run_id,
    r.benchmark.suite,
    r.benchmark.task,
    r.benchmark.instruction,
    r.benchmark.content_sha,
    r.harness.name,
  ]);
}

function dedupeResults(results: RunResult[]): RunResult[] {
  const seen = new Set<string>();
  const out: RunResult[] = [];
  for (const r of results) {
    const key = `${groupKey(r)}\0${r.repeat_index}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(r);
  }
  return out;
}

async function collectSummaries(root: string, out: ReportEntry[]): Promise<void> {
  if (root.endsWith("summary.json")) {
    try {
      await pushSummary(root, out);
    } catch {
    }
    return;
  }
  let entries: Dirent[];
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
    if (entry.isDirectory()) {
      await collectSummaries(join(root, entry.name), out);
    }
  }
}

// A failed repeat's preserved workspace (<repeat>/workspace), the persisted
// declared outputs (<repeat>/output), the copied judge workspace
// (<repeat>/judge), and archived harness journals (<repeat>/sessions) are not
// Metabench results: a run.json planted there must never be read. A repeat dir
// is named by its numeric index and holds run.json or error.json once written;
// the index alone covers a hard kill that lands after workspace/ or sessions/
// exists but before either marker file is written. output/ and judge/ are only
// created after run.json, so they need the marker file. A suite or task that is
// merely named "workspace", "output", "judge", or "sessions" is still read.
export function isPreservedWorkspace(dir: string, entries: readonly Dirent[], name: string): boolean {
  if (name !== "workspace" && name !== "output" && name !== "judge" && name !== "sessions") return false;
  const hasMarker = entries.some((e) => e.isFile() && (e.name === "run.json" || e.name === "error.json"));
  return hasMarker || ((name === "workspace" || name === "sessions") && /^\d+$/.test(basename(dir)));
}

async function collectRaw(root: string, out: RunResult[]): Promise<void> {
  if (root.endsWith("report.json")) {
    try {
      await pushReportResults(root, out);
    } catch {
    }
    return;
  }
  if (root.endsWith("run.json") || root.endsWith("judge.json")) {
    try {
      await pushArtifactPair(dirname(root), out);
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
      if (isPreservedWorkspace(root, entries, entry.name)) continue;
      await collectRaw(full, out);
    } else if (entry.isFile() && entry.name === "run.json") {
      try {
        await pushArtifactPair(root, out);
      } catch {
      }
    } else if (entry.isFile() && entry.name === "report.json") {
      try {
        await pushReportResults(full, out);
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

async function pushArtifactPair(dir: string, out: RunResult[]): Promise<void> {
  const [run, judge] = await Promise.all([
    readRunArtifact(join(dir, "run.json")),
    readJudgeArtifact(join(dir, "judge.json")),
  ]);
  if (run && judge) out.push(joinRunAndJudge(run, judge));
}

async function pushReportResults(path: string, out: RunResult[]): Promise<void> {
  const raw = await readFile(path, "utf8");
  const report = JSON.parse(raw) as Report;
  if (report.schema !== "metabench/report/v1" || !Array.isArray(report.results)) return;
  for (const result of report.results) {
    if (hasValidReportResultProvenance(result)) out.push(result);
  }
}

function hasValidReportResultProvenance(value: unknown): value is RunResult {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const result = value as Record<string, unknown>;
  if (result.schema !== "metabench/result/v1") return false;
  for (const key of ["benchmark", "harness", "execution"] as const) {
    const part = result[key];
    if (!part || typeof part !== "object" || Array.isArray(part)) return false;
  }
  const plugins = (result.harness as Record<string, unknown>).plugins;
  if (plugins !== undefined && !HarnessPluginProvenanceSchema.safeParse(plugins).success) return false;
  const settings = (result.harness as Record<string, unknown>).settings;
  if (settings !== undefined && !HarnessExecutionSettingsSchema.safeParse(settings).success) return false;
  // The bar readRunArtifact sets for run.json: a result whose cost or
  // completion does not parse would render NaN or crash the whole report.
  const correctness = result.correctness as Record<string, unknown> | undefined;
  return RunCostSchema.safeParse(result.run_cost).success && Number.isFinite(correctness?.completion);
}

// Degradation flags on a summary: each means the row is not the measurement it
// claims to be. Shared by the run summary and the report warnings.
export function executionWarnings(execution: RunSummary["execution"]): string[] {
  const out: string[] = [];
  if (execution.proxy_denied) {
    out.push(`egress denied ${execution.proxy_denied} request(s) — the harness may have been crippled, not weak`);
  }
  if (execution.model_unrecognized) out.push("the harness did not recognise the pinned model and fell back");
  if (execution.no_model_activity) {
    out.push(
      "no repeat succeeded and no tokens reached a model — the CLI likely never ran (check credentials); this is not a measurement",
    );
  }
  return out;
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
    out.push("mixed agent network policy (open vs restricted)");
  }
  for (const e of list.filter((x) => x.model === "<unknown>")) {
    out.push(`model unknown for ${e.harness} (pin --model / METABENCH_*_MODEL — cost not computed)`);
  }
  for (const e of list) {
    for (const warning of executionWarnings(e.summary.execution)) out.push(`${e.harness} · ${e.model}: ${warning}`);
  }
  return out;
}

export async function writeReport(outDir: string, report: Report): Promise<void> {
  await mkdir(outDir, { recursive: true });
  await writeJsonAtomic(join(outDir, "report.json"), report);
}
