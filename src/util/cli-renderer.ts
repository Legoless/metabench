import chalk, { Chalk, type ChalkInstance } from "chalk";
import type { RunSummary, StatBlock } from "../results/aggregate.js";
import { preferredCost } from "../results/cost.js";
import { comparabilityWarnings, type ReportEntry } from "../results/report.js";

export interface CliRenderOptions {
  color?: boolean;
}

export interface TableColumn<T> {
  header: string;
  value: (row: T) => unknown;
  align?: "left" | "right";
}

const ANSI_PATTERN = /\x1B\[[0-?]*[ -/]*[@-~]/g;

function palette(options: CliRenderOptions = {}): ChalkInstance {
  return options.color === false ? new Chalk({ level: 0 }) : chalk;
}

function visibleLength(value: string): number {
  return value.replace(ANSI_PATTERN, "").length;
}

function pad(value: string, width: number, align: "left" | "right" = "left"): string {
  const padding = " ".repeat(Math.max(0, width - visibleLength(value)));
  return align === "right" ? `${padding}${value}` : `${value}${padding}`;
}

function cell(value: unknown): string {
  if (value === undefined || value === null || value === "") return "-";
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

export function renderTable<T>(
  rows: T[],
  columns: Array<TableColumn<T>>,
  options: CliRenderOptions = {},
): string {
  const c = palette(options);
  const body = rows.map((row) => columns.map((column) => cell(column.value(row))));
  const widths = columns.map((column, index) =>
    Math.max(
      visibleLength(column.header),
      ...body.map((row) => visibleLength(row[index] ?? "")),
    ),
  );

  const header = columns
    .map((column, index) => pad(column.header, widths[index]!, column.align))
    .join("  ");
  const separator = widths.map((width) => "-".repeat(width)).join("  ");
  const lines = [c.bold(header), c.dim(separator)];
  for (const row of body) {
    lines.push(
      row
        .map((value, index) => pad(value, widths[index]!, columns[index]!.align))
        .join("  "),
    );
  }
  return lines.join("\n");
}

export function renderKeyValues(
  rows: Array<{ label: string; value: unknown }>,
  options: CliRenderOptions = {},
): string {
  return renderTable(
    rows,
    [
      { header: "Field", value: (row) => row.label },
      { header: "Value", value: (row) => row.value },
    ],
    options,
  );
}

export function statusLabel(ok: boolean, options: CliRenderOptions = {}): string {
  const c = palette(options);
  return ok ? c.green("[OK]") : c.red("[FAIL]");
}

export function heading(label: string, options: CliRenderOptions = {}): string {
  return palette(options).bold(label);
}

export function renderMessage(
  message: string,
  tone: "info" | "success" | "warning" | "error" = "info",
  options: CliRenderOptions = {},
): string {
  const c = palette(options);
  const prefix =
    tone === "error"
      ? c.red("[metabench]")
      : tone === "warning"
        ? c.yellow("[metabench]")
        : tone === "success"
          ? c.green("[metabench]")
          : c.cyan("[metabench]");
  return `${prefix} ${message}`;
}

export function formatStat(stat: StatBlock, digits = 3, options: { marker?: boolean } = {}): string {
  if (stat.n === 0) return "-";
  // A single repeat is one draw, not a point estimate. Say so rather than
  // printing a bare mean that reads as precise. `marker: false` is for callers
  // that wrap the number (a percent sign, a compound row) and add the marker
  // once themselves.
  if (stat.n === 1) return options.marker === false ? stat.mean.toFixed(digits) : `${stat.mean.toFixed(digits)} (n=1)`;
  if (stat.stddev === 0) return stat.mean.toFixed(digits);
  return `${stat.mean.toFixed(digits)} +/- ${stat.stddev.toFixed(digits)}`;
}

function formatCost(stat: StatBlock): string {
  return stat.n === 0 ? "-" : `$${formatStat(stat, 4)}`;
}

// Completion is stored as a 0.0–1.0 fraction; present it as a percentage.
function formatPercent(stat: StatBlock, digits = 1): string {
  if (stat.n === 0) return "-";
  const scaled = { ...stat, mean: stat.mean * 100, stddev: stat.stddev * 100 };
  const value = `${formatStat(scaled, digits, { marker: false })}%`;
  return stat.n === 1 ? `${value} (n=1)` : value;
}

function reportWarningRows(reportEntries: ReportEntry[]): Array<{ task: string; warning: string }> {
  const tasks = new Map<string, ReportEntry[]>();
  for (const entry of reportEntries) {
    const key = `${entry.suite}/${entry.task}`;
    const entries = tasks.get(key) ?? [];
    entries.push(entry);
    tasks.set(key, entries);
  }

  const rows: Array<{ task: string; warning: string }> = [];
  for (const [task, entries] of [...tasks.entries()].sort()) {
    for (const warning of comparabilityWarnings(entries)) {
      rows.push({ task, warning });
    }
  }
  return rows;
}

export function renderRunSummary(summary: RunSummary, options: CliRenderOptions = {}): string {
  const c = palette(options);
  const correctness = summary.correctness;
  const cost = summary.run_cost;
  const score = correctness.score.n > 0 ? formatStat(correctness.score) : "-";
  const exitReasons = Object.entries(cost.exit_reasons)
    .map(([reason, count]) => `${reason}:${count}`)
    .join(", ");

  return [
    c.bold("Run summary"),
    renderKeyValues(
      [
        { label: "Benchmark", value: `${summary.benchmark.suite}/${summary.benchmark.task}` },
        { label: "Harness", value: summary.harness.name },
        { label: "Model", value: summary.harness.model ?? "<unknown>" },
        { label: "Repeats", value: `${summary.scored_repeats}/${summary.repeats} scored` },
        { label: "Exit reasons", value: exitReasons },
        // A degraded run must say so: denied egress and a silent model fallback
        // both read as a weak model otherwise.
        ...(summary.execution.proxy_denied
          ? [{
              label: "WARNING",
              value: `egress denied ${summary.execution.proxy_denied} request(s) — the harness may have been crippled, not weak`,
            }]
          : []),
        ...(summary.execution.model_unrecognized
          ? [{ label: "WARNING", value: "the harness did not recognise the pinned model and fell back" }]
          : []),
        ...(summary.execution.no_model_activity
          ? [{
              label: "WARNING",
              value: "no repeat succeeded and no tokens reached a model — the CLI likely never ran (check credentials); this is not a measurement",
            }]
          : []),
      ],
      options,
    ),
    "",
    renderTable(
      [
        { metric: "Completion", value: formatPercent(correctness.completion) },
        { metric: "Score", value: score },
        { metric: "Cost", value: formatCost(preferredCost(summary)) },
        {
          metric: "Tokens",
          value:
            `${formatStat(cost.tokens_in, 0, { marker: false })} in / ` +
            `${formatStat(cost.tokens_out, 0, { marker: false })} out` +
            (cost.tokens_in.n === 1 ? " (n=1)" : ""),
        },
        ...(cost.models ?? []).map((m) => ({
          metric: `  ${m.model}`,
          value: `${Math.round(m.tokens_in)} in / ${Math.round(m.tokens_out)} out`,
        })),
        { metric: "Wall", value: `${formatStat(cost.wall_clock_seconds, 1)}s` },
      ],
      [
        { header: "Metric", value: (row) => row.metric },
        { header: "Value", value: (row) => row.value, align: "right" },
      ],
      options,
    ),
  ].join("\n");
}

export function renderReportSummary(
  entries: ReportEntry[],
  generatedAt: string,
  options: CliRenderOptions = {},
): string {
  const c = palette(options);
  if (entries.length === 0) {
    return `${c.bold("Metabench report")}\nNo summaries found.`;
  }

  const tasks = new Set(entries.map((entry) => `${entry.suite}/${entry.task}`));
  const rows = [...entries].sort((a, b) =>
    `${a.suite}/${a.task}/${a.harness}/${a.model}`.localeCompare(
      `${b.suite}/${b.task}/${b.harness}/${b.model}`,
    ),
  );
  const warnings = reportWarningRows(entries);

  return [
    c.bold("Metabench report"),
    renderKeyValues(
      [
        { label: "Generated", value: generatedAt },
        { label: "Summaries", value: entries.length },
        { label: "Tasks", value: tasks.size },
        { label: "Score rows", value: entries.filter((e) => e.summary.correctness.score.n > 0).length },
      ],
      options,
    ),
    ...(warnings.length > 0
      ? [
          "",
          c.yellow("Comparability warnings"),
          renderTable(
            warnings,
            [
              { header: "Task", value: (row) => row.task },
              { header: "Warning", value: (row) => row.warning },
            ],
            options,
          ),
        ]
      : []),
    "",
    renderTable(
      rows,
      [
        { header: "Task", value: (entry) => `${entry.suite}/${entry.task}` },
        { header: "Harness", value: (entry) => entry.harness },
        { header: "Model", value: (entry) => entry.model },
        { header: "Repeats", value: (entry) => entry.summary.repeats, align: "right" },
        {
          header: "Completion",
          value: (entry) => formatPercent(entry.summary.correctness.completion),
          align: "right",
        },
        {
          header: "Score",
          value: (entry) =>
            entry.summary.correctness.score.n > 0
              ? formatStat(entry.summary.correctness.score)
              : "-",
          align: "right",
        },
        {
          header: "Cost",
          value: (entry) => formatCost(preferredCost(entry.summary)),
          align: "right",
        },
        {
          header: "Wall",
          value: (entry) => `${formatStat(entry.summary.run_cost.wall_clock_seconds, 1)}s`,
          align: "right",
        },
      ],
      options,
    ),
  ].join("\n");
}
