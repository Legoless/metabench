import { useEffect, useMemo, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { FileBrowser, type BrowserFile } from "./FileBrowser";
import { buildReport, renderViewerHtml, type ReportEntry } from "../viewer";

type ReportRow = {
  harness: string;
  benchmark: string;
  completion: number;
  score: number | null;
  costUsd: number;
  wallClockSeconds?: number;
  tokensIn?: number;
  tokensOut?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  model?: string;
};

type SampleReport = {
  id: string;
  title: string;
  label: string;
  summary: string;
  runId: string;
  rows: ReportRow[];
};

type ReportView = "viewer" | "charts" | "files" | "json";

const SAMPLE_REPORTS: SampleReport[] = [
  {
    id: "pathways-real",
    title: "Real pathways comparison",
    label: "2 harnesses x 1 benchmark",
    summary: "Fresh KingdomSlashers pathways run: Codex was faster but lower-scoring; Claude Code reached 70.6% completion and score 71.",
    runId: "20260623-pathways-real",
    rows: [
      {
        harness: "codex",
        benchmark: "kingdomslashers/pathways",
        completion: 42,
        score: 42,
        costUsd: 0,
        wallClockSeconds: 138.147470875,
        tokensIn: 29410,
        tokensOut: 3677,
        cacheReadTokens: 201216,
        model: "codex-cli 0.142.0",
      },
      {
        harness: "claude-code",
        benchmark: "kingdomslashers/pathways",
        completion: 70.6,
        score: 71,
        costUsd: 3.4771480000000006,
        wallClockSeconds: 1028.992776333,
        tokensIn: 3224,
        tokensOut: 59414,
        model: "claude-opus-4-8",
      },
    ],
  },
  {
    id: "language-templates",
    title: "Language template agent run",
    label: "2 harnesses x 2 benchmarks",
    summary: "A parity-only report for two small SHA-256 templates. Score is absent, so only completion and cost chart.",
    runId: "2026-06-23T13-08-44Z",
    rows: [
      { harness: "codex", benchmark: "examples/sha256-node", completion: 100, score: null, costUsd: 0.52 },
      { harness: "codex", benchmark: "examples/sha256-python", completion: 100, score: null, costUsd: 0.58 },
      { harness: "opencode", benchmark: "examples/sha256-node", completion: 100, score: null, costUsd: 0.37 },
      { harness: "opencode", benchmark: "examples/sha256-python", completion: 75, score: null, costUsd: 0.42 },
    ],
  },
  {
    id: "harness-variant",
    title: "Harness variant comparison",
    label: "2 harnesses x 2 benchmarks",
    summary: "A plugin/config sweep where both rows for the visual benchmark carry score, while RandomX remains completion-only.",
    runId: "2026-06-23T13-52-09Z",
    rows: [
      { harness: "claude-code", benchmark: "mining/randomx", completion: 42, score: null, costUsd: 3.86 },
      { harness: "claude-code", benchmark: "kingdomslashers/pathways", completion: 68, score: 338.1, costUsd: 5.12 },
      { harness: "claude-code-ruflo", benchmark: "mining/randomx", completion: 58, score: null, costUsd: 4.21 },
      { harness: "claude-code-ruflo", benchmark: "kingdomslashers/pathways", completion: 86, score: 431.6, costUsd: 5.64 },
    ],
  },
];

export function SampleReports() {
  const [mount, setMount] = useState<HTMLElement | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const openReport = openId ? SAMPLE_REPORTS.find((report) => report.id === openId) ?? null : null;

  useEffect(() => {
    setMount(document.getElementById("sample-report-root"));
  }, []);

  if (!mount) return null;

  return createPortal(
    <>
      <div className="sample-report-grid">
        {SAMPLE_REPORTS.map((report) => (
          <ReportCard key={report.id} report={report} onOpen={() => setOpenId(report.id)} />
        ))}
      </div>
      <ReportModal report={openReport} onClose={() => setOpenId(null)} />
    </>,
    mount,
  );
}

function ReportCard({ report, onOpen }: { report: SampleReport; onOpen: () => void }) {
  const harnesses = unique(report.rows.map((row) => row.harness));
  const benchmarks = unique(report.rows.map((row) => row.benchmark));
  const scoredRows = report.rows.filter((row) => row.score !== null).length;
  const bestCompletion = Math.max(...report.rows.map((row) => row.completion));

  const onKeyDown = (e: ReactKeyboardEvent<HTMLElement>) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      onOpen();
    }
  };

  return (
    <article
      className="sample-report-card"
      role="button"
      tabIndex={0}
      aria-label={`Open ${report.title}`}
      onClick={onOpen}
      onKeyDown={onKeyDown}
    >
      <div className="src-head">
        <span>{report.label}</span>
        <span>{report.rows.length} rows</span>
      </div>
      <h3>{report.title}</h3>
      <p>{report.summary}</p>
      <div className="src-tags" aria-label="included harnesses and benchmarks">
        {harnesses.map((harness) => (
          <span key={harness}>{harness}</span>
        ))}
        {benchmarks.map((benchmark) => (
          <span key={benchmark}>{benchmark}</span>
        ))}
      </div>
      <div className="src-stats">
        <span>
          <b>{bestCompletion}%</b>
          best completion
        </span>
        <span>
          <b>{scoredRows}</b>
          score rows
        </span>
        <span>
          <b>{formatCost(sum(report.rows.map((row) => row.costUsd)))}</b>
          total cost
        </span>
      </div>
    </article>
  );
}

function ReportModal({ report, onClose }: { report: SampleReport | null; onClose: () => void }) {
  const [view, setView] = useState<ReportView>("viewer");

  useEffect(() => {
    if (!report) return;
    setView("viewer");
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onEsc);
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", onEsc);
      document.body.style.overflow = prev;
    };
  }, [report, onClose]);

  const reportJson = report ? toReportJson(report) : null;
  const files = report && reportJson ? buildOutputFiles(report, reportJson) : [];

  return (
    <div
      className={"bmodal-back" + (report ? " open" : "")}
      aria-hidden={!report}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="bmodal report-modal" role="dialog" aria-modal="true" aria-labelledby="reportModalTitle">
        <div className="bmodal-head">
          <div>
            <span className="hslug">results/report/report.json</span>
            <div className="htitle" id="reportModalTitle">
              {report?.title}
            </div>
          </div>
          <button className="bmodal-x" type="button" aria-label="Close report" onClick={onClose}>
            x
          </button>
        </div>

        <div className="bmodal-body">
          {report && reportJson && (
            <>
              <div className="report-tabs" role="tablist" aria-label="report views">
                <button
                  className={view === "viewer" ? "active" : ""}
                  type="button"
                  role="tab"
                  aria-selected={view === "viewer"}
                  onClick={() => setView("viewer")}
                >
                  viewer
                </button>
                {(["charts", "files", "json"] as const).map((key) => (
                  <button
                    key={key}
                    className={view === key ? "active" : ""}
                    type="button"
                    role="tab"
                    aria-selected={view === key}
                    onClick={() => setView(key)}
                  >
                    {key === "files" ? "Output files" : key}
                  </button>
                ))}
              </div>

              {view === "viewer" && (
                <SampleReportViewer report={report} />
              )}

              {view === "charts" && (
                <>
                  <ReportCharts reportJson={reportJson} />
                  <div className="report-title modal-report-title">
                    <span className="rt-k">report table</span>
                    <span className="rt-v">{report.label}</span>
                  </div>
                  <ReportTable rows={report.rows} />
                </>
              )}

              {view === "files" && <FileBrowser files={files} />}

              {view === "json" && (
                <div className="report-json-block">
                  <div className="rjb-head">
                    <span>report.json</span>
                    <small>single inspectable artifact</small>
                  </div>
                  <pre>{JSON.stringify(reportJson, null, 2)}</pre>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}

function SampleReportViewer({ report }: { report: SampleReport }) {
  const entries = useMemo(() => reportToEntries(report), [report]);
  const reportObj = useMemo(() => buildReport(entries), [entries]);
  const html = useMemo(() => renderViewerHtml(reportObj), [reportObj]);

  return (
    <div className="viewer-embed">
      <div className="viewer-embed-bar">
        <button
          type="button"
          className="vb-open"
          onClick={() => {
            const blob = new Blob([html], { type: "text/html" });
            const url = URL.createObjectURL(blob);
            window.open(url, "_blank");
            setTimeout(() => URL.revokeObjectURL(url), 10000);
          }}
        >
          Open in new tab
        </button>
        <span className="vb-note">Same viewer as <code>metabench view-report</code></span>
      </div>
      <iframe srcDoc={html} className="viewer-iframe" title="Report viewer" />
    </div>
  );
}

function reportToEntries(report: SampleReport): ReportEntry[] {
  return report.rows.map((row) => {
    const [suite, task] = row.benchmark.includes("/")
      ? [row.benchmark.slice(0, row.benchmark.indexOf("/")), row.benchmark.slice(row.benchmark.indexOf("/") + 1)]
      : [row.benchmark, ""];
    return {
      suite,
      task,
      harness: row.harness,
      model: row.model ?? row.harness,
      source: `results/${report.runId}/${row.benchmark}/${row.harness}/summary.json`,
      summary: {
        schema: "metabench/summary/v1",
        run_id: report.runId,
        benchmark: {
          suite,
          task,
          instruction: "default",
          manifest_sha: "0".repeat(64),
          content_sha: "1".repeat(64),
        },
        harness: {
          name: row.harness,
          version: "1.0.0",
          model: row.model,
        },
        host: { os: "linux", arch: "arm64", cpu: "unknown", cores: 8 },
        execution: { docker_enabled: true, isolated: true },
        repeats: 1,
        scored_repeats: 1,
        correctness: {
          pass_rate: stat(row.completion / 100),
          completion: stat(row.completion),
          score: row.score === null ? stat(0, 0, 0) : stat(row.score),
          fixtures_passed: stat(1),
          all_passed_count: row.completion >= 100 ? 1 : 0,
        },
        run_cost: {
          wall_clock_seconds: row.wallClockSeconds !== undefined ? stat(row.wallClockSeconds) : stat(0, 0, 0),
          tokens_in: row.tokensIn !== undefined ? stat(row.tokensIn) : stat(0, 0, 0),
          tokens_out: row.tokensOut !== undefined ? stat(row.tokensOut) : stat(0, 0, 0),
          cost_usd: stat(row.costUsd),
          computed_cost_usd: stat(row.costUsd),
          exit_reasons: { success: 1 },
        },
      },
    };
  });
}

function stat(mean: number, stddev = 0, n = 1) {
  return { mean, median: mean, stddev, mad: 0, cv: mean !== 0 ? stddev / Math.abs(mean) : 0, min: mean, max: mean, n };
}

function ReportCharts({ reportJson }: { reportJson: ReturnType<typeof toReportJson> }) {
  const completionPoints = reportJson.charts.cost_vs_completion.map((point) => ({
    key: `${point.harness}-${point.benchmark}-completion`,
    label: `${point.harness} · ${point.benchmark}`,
    color: colorForHarness(point.harness),
    x: point.x,
    y: point.y,
  }));
  const scorePoints = reportJson.charts.cost_vs_score.map((point) => ({
    key: `${point.harness}-${point.benchmark}-score`,
    label: `${point.harness} · ${point.benchmark}`,
    color: colorForHarness(point.harness),
    x: point.x,
    y: point.y,
  }));
  const scoreMax = scorePoints.length > 0 ? Math.max(...scorePoints.map((point) => point.y)) * 1.15 : 1;

  return (
    <div className="report-chart-grid">
      <ScatterChart
        title="Cost vs completion"
        xLabel="cost_usd"
        yLabel="completion %"
        points={completionPoints}
        yMax={100}
      />
      <ScatterChart
        title="Cost vs score"
        xLabel="cost_usd"
        yLabel="score"
        points={scorePoints}
        yMax={scoreMax}
        emptyLabel="No score-bearing rows in this report."
      />
    </div>
  );
}

type ScatterPoint = {
  key: string;
  label: string;
  color: string;
  x: number;
  y: number;
};

function ScatterChart({
  title,
  xLabel,
  yLabel,
  points,
  yMax,
  emptyLabel,
}: {
  title: string;
  xLabel: string;
  yLabel: string;
  points: ScatterPoint[];
  yMax: number;
  emptyLabel?: string;
}) {
  const maxX = Math.max(1, ...points.map((point) => point.x));
  const xMax = maxX * 1.12;
  const left = 58;
  const top = 24;
  const width = 372;
  const height = 188;
  const x = (value: number) => left + (value / xMax) * width;
  const y = (value: number) => top + (1 - value / yMax) * height;

  return (
    <div className="chart-card">
      <h4>{title}</h4>
      {points.length === 0 ? (
        <div className="chart-empty">{emptyLabel}</div>
      ) : (
        <>
          <svg className="scatter-chart" viewBox="0 0 500 275" role="img" aria-label={title}>
            <line x1={left} y1={top} x2={left} y2={top + height} className="axis-line" />
            <line x1={left} y1={top + height} x2={left + width} y2={top + height} className="axis-line" />
            {[0, 0.5, 1].map((tick) => (
              <g key={tick}>
                <line x1={left} y1={top + height * tick} x2={left + width} y2={top + height * tick} className="grid-line" />
              </g>
            ))}
            <text x={left} y={top + height + 34} className="chart-axis-label">
              {xLabel}
            </text>
            <text x={left} y={top - 8} className="chart-axis-label">
              {yLabel}
            </text>
            <text x={left - 10} y={top + height + 4} className="chart-tick">
              0
            </text>
            <text x={left + width - 30} y={top + height + 22} className="chart-tick">
              {formatCost(xMax)}
            </text>
            <text x={left - 44} y={top + 5} className="chart-tick">
              {Math.round(yMax)}
            </text>
            {points.map((point) => (
              <g key={point.key}>
                <circle cx={x(point.x)} cy={y(point.y)} r="6" fill={point.color} />
                <circle cx={x(point.x)} cy={y(point.y)} r="11" fill={point.color} opacity="0.12" />
              </g>
            ))}
          </svg>
          <div className="chart-legend">
            {points.map((point) => (
              <span key={point.key}>
                <i style={{ background: point.color }} />
                {point.label}
              </span>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

function ReportTable({ rows }: { rows: ReportRow[] }) {
  return (
    <div className="report-table-wrap">
      <table className="report-table">
        <thead>
          <tr>
            <th>harness</th>
            <th>benchmark</th>
            <th>completion</th>
            <th>score</th>
            <th>cost</th>
            <th>wall</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={`${row.harness}-${row.benchmark}`}>
              <td>{row.harness}</td>
              <td>{row.benchmark}</td>
              <td>
                <span className={row.completion >= 80 ? "ok" : "warn"}>{row.completion}%</span>
              </td>
              <td>{row.score === null ? <span className="mute">-</span> : row.score.toFixed(1)}</td>
              <td>{formatCost(row.costUsd)}</td>
              <td>{row.wallClockSeconds === undefined ? <span className="mute">-</span> : formatSeconds(row.wallClockSeconds)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function toReportJson(report: SampleReport) {
  return {
    schema: "metabench.report.v1",
    run_id: report.runId,
    harnesses: unique(report.rows.map((row) => row.harness)),
    benchmarks: unique(report.rows.map((row) => row.benchmark)),
    rows: report.rows.map((row) => ({
      harness: row.harness,
      benchmark: row.benchmark,
      completion: row.completion,
      score: row.score,
      cost_usd: row.costUsd,
      wall_clock_seconds: row.wallClockSeconds,
      tokens_in: row.tokensIn,
      tokens_out: row.tokensOut,
      cache_read_tokens: row.cacheReadTokens,
      cache_creation_tokens: row.cacheCreationTokens,
      model: row.model,
    })),
    charts: {
      cost_vs_completion: report.rows.map((row) => ({
        harness: row.harness,
        benchmark: row.benchmark,
        x: row.costUsd,
        y: row.completion,
      })),
      cost_vs_score: report.rows
        .flatMap((row) =>
          row.score === null
            ? []
            : [
                {
                  harness: row.harness,
                  benchmark: row.benchmark,
                  x: row.costUsd,
                  y: row.score,
                },
              ],
        ),
    },
  };
}

function buildOutputFiles(report: SampleReport, reportJson: ReturnType<typeof toReportJson>): BrowserFile[] {
  const files: BrowserFile[] = [
    {
      path: "results/report/report.json",
      content: JSON.stringify(reportJson, null, 2),
    },
    {
      path: "results/report/report.md",
      content: reportMarkdown(report),
    },
  ];

  for (const row of report.rows) {
    const base = `results/${report.runId}/${row.benchmark}/${row.harness}`;
    files.push(
      {
        path: `${base}/summary.json`,
        content: JSON.stringify(
          {
            harness: row.harness,
            benchmark: row.benchmark,
            repeats: 1,
            completion: { mean: row.completion, stddev: 0 },
            score: row.score === null ? null : { mean: row.score, stddev: 0 },
            run_cost: runCost(row),
          },
          null,
          2,
        ),
      },
      {
        path: `${base}/0/result.json`,
        content: JSON.stringify(
          {
            harness: row.harness,
            benchmark: row.benchmark,
            completion: row.completion,
            score: row.score,
            run_cost: runCost(row),
            artifacts: ["test-result.json", "workspace-diff.json", "completion.json"],
          },
          null,
          2,
        ),
      },
      {
        path: `${base}/0/test-result.json`,
        content: JSON.stringify(
          {
            completion: row.completion,
            score: row.score,
            passed: row.completion === 100 ? 1 : 0,
            failed: row.completion === 100 ? 0 : 1,
            total: 1,
            failures: row.completion === 100 ? [] : [{ name: "sample", expected: "complete", actual: "partial" }],
          },
          null,
          2,
        ),
      },
      {
        path: `${base}/0/workspace-diff.json`,
        content: JSON.stringify(
          {
            files_changed: ["Sources/Solve.swift"],
            added: [],
            modified: ["Sources/Solve.swift"],
            deleted: [],
          },
          null,
          2,
        ),
      },
      {
        path: `${base}/0/completion.json`,
        content: JSON.stringify(
          {
            claimed_complete: row.completion === 100,
            note: row.completion === 100 ? "Generated output passed the benchmark." : "Generated output was measurable but incomplete.",
          },
          null,
          2,
        ),
      },
    );
  }

  return files;
}

function reportMarkdown(report: SampleReport) {
  const lines = [
    `# ${report.title}`,
    "",
    "| harness | benchmark | completion | score | cost | wall |",
    "| --- | --- | ---: | ---: | ---: | ---: |",
    ...report.rows.map(
      (row) =>
        `| ${row.harness} | ${row.benchmark} | ${row.completion}% | ${row.score === null ? "-" : row.score.toFixed(1)} | ${formatCost(row.costUsd)} | ${
          row.wallClockSeconds === undefined ? "-" : formatSeconds(row.wallClockSeconds)
        } |`,
    ),
  ];
  return lines.join("\n");
}

function runCost(row: ReportRow) {
  return {
    cost_usd: row.costUsd,
    ...(row.wallClockSeconds === undefined ? {} : { wall_clock_seconds: row.wallClockSeconds }),
    ...(row.tokensIn === undefined ? {} : { tokens_in: row.tokensIn }),
    ...(row.tokensOut === undefined ? {} : { tokens_out: row.tokensOut }),
    ...(row.cacheReadTokens === undefined ? {} : { cache_read_tokens: row.cacheReadTokens }),
    ...(row.cacheCreationTokens === undefined ? {} : { cache_creation_tokens: row.cacheCreationTokens }),
  };
}

function colorForHarness(harness: string) {
  if (harness.includes("codex")) return "#5bc7ff";
  if (harness.includes("claude")) return "#cdf24a";
  if (harness.includes("opencode")) return "#ffb44c";
  return "#f2f2f0";
}

function unique(values: string[]) {
  return [...new Set(values)];
}

function sum(values: number[]) {
  return values.reduce((total, value) => total + value, 0);
}

function formatCost(value: number) {
  return "$" + value.toFixed(2);
}

function formatSeconds(value: number) {
  return `${value.toFixed(1)}s`;
}
