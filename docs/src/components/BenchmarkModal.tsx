import { useEffect, useMemo, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { BENCH_DETAIL, type BenchDetail, type OutputExample, type Vector } from "../benchmarks";
import { buildReport, renderViewerHtml, type ReportEntry } from "../viewer";
import { CodeBlock, Facts, Section } from "./DetailModalParts";
import { FileBrowser } from "./FileBrowser";

export function BenchmarkModal({ openKey, onClose }: { openKey: string | null; onClose: () => void }) {
  const detail: BenchDetail | null = openKey ? BENCH_DETAIL[openKey] ?? null : null;

  // Esc to close + lock body scroll while open.
  useEffect(() => {
    if (!detail) return;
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
  }, [detail, onClose]);

  return (
    <div
      className={"bmodal-back" + (detail ? " open" : "")}
      aria-hidden={!detail}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="bmodal" role="dialog" aria-modal="true" aria-labelledby="bmodalTitle">
        <div className="bmodal-head">
          <div>
            <span className="hslug">{detail?.slug}</span>
            <div className="htitle" id="bmodalTitle">
              {detail?.title}
            </div>
          </div>
          <button className="bmodal-x" type="button" aria-label="Close detail" onClick={onClose}>
            ✕
          </button>
        </div>

        <div className="bmodal-body">
          {detail && (
            <>
              <div className="chiprow">
                {detail.chips.map((c, i) => (
                  <span key={i} className={"btag" + (c[0] ? " " + c[0] : "")}>
                    {c[1]}
                  </span>
                ))}
              </div>

              <Section label="what it tests">
                <p>{detail.summary}</p>
              </Section>

              <Section label="how to run">
                <CodeBlock text={detail.run} />
              </Section>

              {detail.outputExample && (
                <Section label="output example · what a run produces">
                  <OutputExampleView detail={detail} ex={detail.outputExample} />
                </Section>
              )}

              {detail.facts.length > 0 && (
                <Section label="at a glance · derived from benchmark.json">
                  <Facts facts={detail.facts} />
                </Section>
              )}

              {detail.vectors && detail.vectors.length > 0 && (
                <Section label="parity test vectors · judge/fixtures.json">
                  <Vectors vectors={detail.vectors} />
                </Section>
              )}

              {detail.files.length > 0 && (
                <Section label={`files · benchmarks/${detail.filesKey}/ · live`}>
                  <FileBrowser files={detail.files} />
                </Section>
              )}

              <p className="msrc">
                source · <b>{detail.source}</b>
              </p>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

function Vectors({ vectors }: { vectors: Vector[] }) {
  return (
    <table className="vtab">
      <thead>
        <tr>
          <th>key</th>
          <th>input</th>
          <th>expected hash</th>
        </tr>
      </thead>
      <tbody>
        {vectors.map((r, i) => (
          <tr key={i}>
            <td>{r.key}</td>
            <td>{r.input}</td>
            <td className="hash">{r.hash}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function OutputExampleView({ detail, ex }: { detail: BenchDetail; ex: OutputExample }) {
  const [viewerOpen, setViewerOpen] = useState(false);
  const viewerHtml = useMemo(() => renderViewerHtml(buildReport(outputExampleToEntries(detail, ex))), [detail, ex]);
  const reportRow = useMemo(() => outputExampleReportRow(detail, ex), [detail, ex]);
  const openViewer = () => setViewerOpen(true);
  const onOpenKeyDown = (e: ReactKeyboardEvent<HTMLTableRowElement>) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      openViewer();
    }
  };
  const testJson = JSON.stringify(
    {
      passed: ex.testResult.passed,
      failed: ex.testResult.failed,
      total: ex.testResult.total,
      failures: ex.testResult.failures,
      duration_seconds: 0.12,
      completion: ex.testResult.completion,
      ...(ex.testResult.score !== undefined && { score: ex.testResult.score }),
      ...(ex.testResult.scoreLabel && { score_label: ex.testResult.scoreLabel }),
    },
    null,
    2,
  );

  return (
    <div className="ox">
      <div className="report-panel ox-report-panel">
        <div className="report-title">
          <span className="rt-k">reports</span>
          <span className="rt-v">1 available</span>
        </div>
        <div className="report-table-wrap">
          <table className="report-table ox-report-table">
            <thead>
              <tr>
                <th>report</th>
                <th>harnesses</th>
                <th>completion</th>
                <th>score rows</th>
                <th>cost</th>
                <th>open</th>
              </tr>
            </thead>
            <tbody>
              <tr
                className="ox-report-row"
                role="button"
                tabIndex={0}
                aria-label={`Open ${detail.title} report viewer`}
                onClick={openViewer}
                onKeyDown={onOpenKeyDown}
              >
                <td>
                  <b>{reportRow.title}</b>
                  <span>{reportRow.slug}</span>
                </td>
                <td>{reportRow.harnesses}</td>
                <td>
                  <span className={reportRow.bestCompletion >= 80 ? "ok" : reportRow.bestCompletion >= 50 ? "warn" : "bad"}>
                    {formatPercent(reportRow.bestCompletion)}
                  </span>
                </td>
                <td>{reportRow.scoreRows}</td>
                <td>{formatCost(reportRow.totalCost)}</td>
                <td>
                  <button
                    type="button"
                    className="vb-open ox-open"
                    onClick={(e) => {
                      e.stopPropagation();
                      openViewer();
                    }}
                  >
                    Open
                  </button>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      <p className="ox-note">{ex.note}</p>

      <div className="ox-files">
        <div className="ox-file-label">test-result.json</div>
        <CodeBlock text={testJson} />
      </div>
      <ReportViewerPopup title={detail.title} html={viewerHtml} open={viewerOpen} onClose={() => setViewerOpen(false)} />
    </div>
  );
}

function ReportViewerPopup({ title, html, open, onClose }: { title: string; html: string; open: boolean; onClose: () => void }) {
  useEffect(() => {
    if (!open) return;
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    document.addEventListener("keydown", onEsc, true);
    return () => document.removeEventListener("keydown", onEsc, true);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      className="report-popup-back"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="report-popup" role="dialog" aria-modal="true" aria-labelledby="outputReportViewerTitle">
        <div className="bmodal-head report-popup-head">
          <div>
            <span className="hslug">metabench report viewer</span>
            <div className="htitle" id="outputReportViewerTitle">
              {title}
            </div>
          </div>
          <button className="bmodal-x" type="button" aria-label="Close report viewer" onClick={onClose}>
            x
          </button>
        </div>
        <iframe srcDoc={html} className="report-popup-frame" title={`${title} report viewer`} />
      </div>
    </div>
  );
}

function outputExampleReportRow(detail: BenchDetail, ex: OutputExample) {
  return {
    title: detail.title,
    slug: `results/report/${detail.filesKey}/report.json`,
    harnesses: ex.rows.length,
    bestCompletion: Math.max(...ex.rows.map((row) => row.completion)),
    scoreRows: ex.rows.filter((row) => row.score !== null && row.score !== undefined).length,
    totalCost: ex.rows.reduce((total, row) => total + (row.costUsd ?? 0), 0),
  };
}

function outputExampleToEntries(detail: BenchDetail, ex: OutputExample): ReportEntry[] {
  const [suite, task] = detail.filesKey.includes("/")
    ? [detail.filesKey.slice(0, detail.filesKey.indexOf("/")), detail.filesKey.slice(detail.filesKey.indexOf("/") + 1)]
    : [detail.filesKey, ""];
  const runId = `docs-${detail.filesKey.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "")}`;
  return ex.rows.map((row) => ({
    suite,
    task,
    harness: row.harness,
    model: row.model ?? row.harness,
    source: `results/${runId}/${detail.filesKey}/${row.harness}/summary.json`,
    summary: {
      schema: "metabench/summary/v1",
      run_id: runId,
      benchmark: {
        suite,
        task,
        instruction: "default",
        manifest_sha: "0".repeat(64),
        content_sha: "1".repeat(64),
      },
      harness: {
        name: row.harness,
        version: "example",
        model: row.model,
      },
      host: { os: "linux", arch: "arm64", cpu: "unknown", cores: 8 },
      execution: { docker_enabled: true, isolated: true },
      repeats: 1,
      scored_repeats: 1,
      correctness: {
        pass_rate: stat(row.completion / 100),
        completion: stat(row.completion),
        score: row.score === null || row.score === undefined ? stat(0, 0, 0) : stat(row.score),
        ...(row.score !== null && row.score !== undefined && ex.testResult.scoreLabel ? { score_label: ex.testResult.scoreLabel } : {}),
        fixtures_passed: stat(Math.round((ex.testResult.total * row.completion) / 100)),
        all_passed_count: row.completion >= 100 ? 1 : 0,
      },
      run_cost: {
        wall_clock_seconds: optionalStat(row.wallClockSeconds),
        tokens_in: optionalStat(row.tokensIn),
        tokens_out: optionalStat(row.tokensOut),
        cost_usd: optionalStat(row.costUsd),
        computed_cost_usd: optionalStat(row.costUsd),
        exit_reasons: { success: 1 },
      },
    },
  }));
}

function optionalStat(value: number | undefined) {
  return value === undefined ? stat(0, 0, 0) : stat(value);
}

function stat(mean: number, stddev = 0, n = 1) {
  return { mean, median: mean, stddev, mad: 0, cv: mean !== 0 ? stddev / Math.abs(mean) : 0, min: mean, max: mean, n };
}

function formatPercent(value: number) {
  return `${Number.isInteger(value) ? value.toFixed(0) : value.toFixed(1)}%`;
}

function formatCost(value: number) {
  return "$" + value.toFixed(2);
}
