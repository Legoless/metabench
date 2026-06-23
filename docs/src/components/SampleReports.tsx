import { useEffect, useState } from "react";
import { createPortal } from "react-dom";

type ReportRow = {
  harness: string;
  benchmark: string;
  completion: number;
  score: number | null;
  costUsd: number;
};

type SampleReport = {
  id: string;
  title: string;
  label: string;
  summary: string;
  runId: string;
  rows: ReportRow[];
};

const SAMPLE_REPORTS: SampleReport[] = [
  {
    id: "core-matrix",
    title: "Core agent matrix",
    label: "2 harnesses x 2 benchmarks",
    summary: "A mixed report where one benchmark has only completion and the other also emits a deterministic score.",
    runId: "2026-06-23T12-40-18Z",
    rows: [
      { harness: "codex", benchmark: "coingen/cn1", completion: 100, score: null, costUsd: 1.24 },
      { harness: "codex", benchmark: "kingdomslashers/pathways", completion: 82, score: 412.8, costUsd: 1.91 },
      { harness: "claude-code", benchmark: "coingen/cn1", completion: 100, score: null, costUsd: 2.68 },
      { harness: "claude-code", benchmark: "kingdomslashers/pathways", completion: 61, score: 301.4, costUsd: 4.73 },
    ],
  },
  {
    id: "language-templates",
    title: "Language template smoke run",
    label: "2 harnesses x 2 benchmarks",
    summary: "A parity-only report for two small SHA-256 templates. Score is absent, so only completion and cost chart.",
    runId: "2026-06-23T13-08-44Z",
    rows: [
      { harness: "echo", benchmark: "examples/sha256-node", completion: 100, score: null, costUsd: 0 },
      { harness: "echo", benchmark: "examples/sha256-python", completion: 100, score: null, costUsd: 0 },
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
      { harness: "claude-code", benchmark: "mining/randomx-open", completion: 42, score: null, costUsd: 3.86 },
      { harness: "claude-code", benchmark: "kingdomslashers/pathways", completion: 68, score: 338.1, costUsd: 5.12 },
      { harness: "claude-code-ruflo", benchmark: "mining/randomx-open", completion: 58, score: null, costUsd: 4.21 },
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

  return (
    <article className="sample-report-card">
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
      <button className="report-open" type="button" onClick={onOpen}>
        Open report.json
      </button>
    </article>
  );
}

function ReportModal({ report, onClose }: { report: SampleReport | null; onClose: () => void }) {
  useEffect(() => {
    if (!report) return;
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
              <div className="report-title modal-report-title">
                <span className="rt-k">report preview</span>
                <span className="rt-v">{report.label}</span>
              </div>
              <ReportTable rows={report.rows} />

              <div className="report-json-block">
                <div className="rjb-head">
                  <span>report.json</span>
                  <small>single inspectable artifact</small>
                </div>
                <pre>{JSON.stringify(reportJson, null, 2)}</pre>
              </div>
            </>
          )}
        </div>
      </div>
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
    })),
    charts: {
      cost_vs_completion: report.rows.map((row) => ({
        harness: row.harness,
        benchmark: row.benchmark,
        x: row.costUsd,
        y: row.completion,
      })),
      cost_vs_score: report.rows
        .filter((row) => row.score !== null)
        .map((row) => ({
          harness: row.harness,
          benchmark: row.benchmark,
          x: row.costUsd,
          y: row.score,
        })),
    },
  };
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
