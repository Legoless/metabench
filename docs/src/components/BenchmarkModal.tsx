import { useEffect, useMemo, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { BENCH_DETAIL, type BenchDetail, type OutputExample } from "../benchmarks";
import { navigatePopup, usePopupRoute } from "../hooks/usePopupHash";
import { buildReport, renderViewerHtml, UNSCORED_EXIT_REASONS, type RunResult } from "../viewer";
import { sampleExitReason } from "../sampleExitReason";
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

              {detail.facts.length > 0 && (
                <Section label="at a glance · derived from benchmark.json">
                  <Facts facts={detail.facts} />
                </Section>
              )}

              {detail.outputExamples && detail.outputExamples.length > 0 && openKey && (
                <Section label="output example · what a run produces">
                  <OutputExampleView benchmarkKey={openKey} detail={detail} examples={detail.outputExamples} />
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

function OutputExampleView({ benchmarkKey, detail, examples }: { benchmarkKey: string; detail: BenchDetail; examples: OutputExample[] }) {
  const route = usePopupRoute();
  const allReportsRoute = "all";
  const sorted = useMemo(() => [...examples].sort((a, b) => b.date.localeCompare(a.date)), [examples]);
  const openDate = route?.kind === "benchmark" && route.key === benchmarkKey ? route.report : null;
  const viewingAll = openDate === allReportsRoute;
  const openExamples = useMemo(() => {
    if (viewingAll) return sorted;
    const example = openDate ? sorted.find((e) => e.date === openDate) : null;
    return example ? [example] : [];
  }, [openDate, sorted, viewingAll]);
  const openExample = viewingAll ? null : openExamples[0] ?? null;
  // Empty price table: the viewer falls back to each result's harness-reported
  // cost_usd, so the embedded sample shows the example's costs rather than
  // pricing its illustrative token counts.
  const viewerHtml = useMemo(
    () =>
      openExamples.length > 0
        ? renderViewerHtml(
            buildReport(openExamples.flatMap((example) => outputExampleToResults(detail, example))),
            { asOf: "", rules: [] },
            {
              embedded: true,
              modelEfforts: SAMPLE_MODEL_EFFORT,
              taskDescriptions: { [detail.filesKey]: detail.summary },
              // Failure reasons ride on the embedded report results
              // (skipped_reason / agent_claim.errors); the viewer displays them
              // from the report only.
            },
          )
        : "",
    [detail, openExamples],
  );
  const rows = useMemo(() => sorted.map((ex) => outputExampleReportRow(ex)), [sorted]);
  const hasScores = rows.some((r) => r.scoreRows > 0);
  const openViewer = (date: string) => navigatePopup({ kind: "benchmark", key: benchmarkKey, report: date }, "push");
  const closeViewer = () => navigatePopup({ kind: "benchmark", key: benchmarkKey, report: null }, "replace");
  const onOpenKeyDown = (date: string) => (e: ReactKeyboardEvent<HTMLTableRowElement>) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      openViewer(date);
    }
  };
  return (
    <div className="ox">
      <div className="report-panel ox-report-panel">
        <div className="report-title">
          <span className="rt-k">reports</span>
          <button className="report-all" type="button" onClick={() => openViewer(allReportsRoute)}>
            View all {examples.length} reports
          </button>
        </div>
        <div className="report-table-wrap">
          <table className="report-table ox-report-table">
            <thead>
              <tr>
                <th>date</th>
                <th>harnesses</th>
                <th>models · effort</th>
                <th>completion</th>
                {hasScores && <th>score rows</th>}
                <th>cost</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((reportRow) => (
                <tr
                  key={reportRow.date}
                  className="ox-report-row"
                  role="button"
                  tabIndex={0}
                  aria-label={`Open ${detail.title} ${reportRow.date} report viewer`}
                  onClick={() => openViewer(reportRow.date)}
                  onKeyDown={onOpenKeyDown(reportRow.date)}
                >
                  <td>
                    <b>{reportRow.date}</b>
                  </td>
                  <td>{reportRow.harnesses.join(" · ")}</td>
                  <td>{reportRow.models.join(" · ")}</td>
                  <td>
                    {reportRow.averageCompletion === undefined ? (
                      "—"
                    ) : (
                      <span className={reportRow.averageCompletion >= 80 ? "ok" : reportRow.averageCompletion >= 50 ? "warn" : "bad"}>
                        {formatPercent(reportRow.averageCompletion)}
                      </span>
                    )}
                  </td>
                  {hasScores && <td>{reportRow.scoreRows}</td>}
                  <td>{formatCost(reportRow.totalCost)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
      <ReportViewerPopup
        title={viewingAll ? `${detail.title} · all reports` : openExample ? `${detail.title} · ${openExample.date}` : detail.title}
        html={viewerHtml}
        open={openExamples.length > 0}
        onClose={closeViewer}
      />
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
            <span className="hslug">Metabench report viewer</span>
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

const SAMPLE_MODEL_EFFORT: Record<string, string> = {
  "claude-opus-4-8": "max",
  "claude-fable-5-1": "max",
  "claude-fable-5": "max",
  "gpt-5.5": "xhigh",
  "gpt-5.6-sol": "ultra",
  "gpt-6-astra": "ultra",
  "grok-4.6": "high",
  "grok-4.5": "high",
  "kimi-k3": "max",
  "composer-2.5": "default",
  "grok-4.7-xhigh": "xhigh",
  "kimi-code/k3": "max",
  "openrouter/z-ai/glm-5.2": "default",
};

function outputExampleReportRow(ex: OutputExample) {
  const costs = ex.rows.map((row) => row.costUsd);
  // Refusals and operator-cut runs are not coding outcomes: average only the
  // scored rows, and show "—" when none were measured.
  const scored = ex.rows.filter(
    (row) => !UNSCORED_EXIT_REASONS.includes(sampleExitReason(row.completion, sampleFailureReasons(ex, row))),
  );
  return {
    date: ex.date,
    harnesses: [...new Set(ex.rows.map((row) => row.harness))],
    models: [...new Set(ex.rows.map((row) => row.model ? `${row.model} (${SAMPLE_MODEL_EFFORT[row.model] ?? "unknown"})` : "—"))],
    averageCompletion: scored.length > 0
      ? scored.reduce((total, row) => total + row.completion, 0) / scored.length
      : undefined,
    scoreRows: ex.rows.filter((row) => row.score !== null && row.score !== undefined).length,
    totalCost: costs.every((cost): cost is number => cost !== undefined)
      ? costs.reduce((total, cost) => total + cost, 0)
      : undefined,
  };
}

// Map sample-row failure notes onto the result fields the viewer reads from a
// real report (correctness.skipped_reason + agent_claim.errors). Prefer
// harness-prefixed notes for multi-harness sample days.
function sampleFailureReasons(ex: OutputExample, row: OutputExample["rows"][number]): string[] {
  const failures = ex.testResult.failures ?? [];
  if (failures.length === 0) return [];
  const prefixed = failures
    .filter((f) => f.startsWith(`${row.harness}:`) || f.startsWith(`${row.harness} `))
    .map((f) => f.replace(new RegExp(`^${row.harness}:\\s*`), "").trim())
    .filter(Boolean);
  if (prefixed.length > 0) return prefixed;
  if (ex.rows.length === 1) return failures.map((f) => f.trim()).filter(Boolean);
  return [];
}

// Synthesize one joined raw result per sample row. The report embeds these raw
// results and the viewer derives the per-benchmark aggregates + charts, exactly
// as it does for a real report. Failure reasons are on the result itself so the
// viewer does not need a separate taskFailures config injection.
function outputExampleToResults(detail: BenchDetail, ex: OutputExample): RunResult[] {
  const [suite, task] = detail.filesKey.includes("/")
    ? [detail.filesKey.slice(0, detail.filesKey.indexOf("/")), detail.filesKey.slice(detail.filesKey.indexOf("/") + 1)]
    : [detail.filesKey, ""];
  const runId = `docs-${detail.filesKey.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "")}-${ex.date}`;
  const scored = (row: OutputExample["rows"][number]) => row.score !== null && row.score !== undefined;
  return ex.rows.map((row) => {
    const failureReasons = sampleFailureReasons(ex, row);
    const skipped = failureReasons.some((f) => /grading was skipped|no completion json|contract invalid/i.test(f));
    return {
      schema: "metabench/result/v1" as const,
      run_id: runId,
      repeat_index: 0,
      timestamp: `${ex.date}T00:00:00.000Z`,
      metabench: { version: "example" },
      host: { os: "linux", arch: "arm64", cpu: "unknown", cores: 8 },
      benchmark: {
        suite,
        task,
        instruction: "default",
        manifest_sha: "0".repeat(64),
        content_sha: "1".repeat(64),
      },
      harness: { name: row.harness, version: "example", model: row.model },
      execution: { isolated: true },
      run_cost: {
        wall_clock_seconds: row.wallClockSeconds ?? 0,
        adapter_reported_wall_clock_seconds: row.wallClockSeconds ?? 0,
        tokens_in: row.tokensIn ?? 0,
        tokens_out: row.tokensOut ?? 0,
        cache_read_tokens: row.cacheReadTokens ?? 0,
        cache_creation_tokens: row.cacheCreationTokens ?? 0,
        cost_usd: row.costUsd ?? 0,
        ...(row.costUsd === undefined ? { cost_usd_available: false } : {}),
        exit_reason: sampleExitReason(row.completion, failureReasons),
      },
      agent_claim: {
        contract_present: !skipped,
        contract_valid: !skipped,
        success: row.completion >= 100 && failureReasons.length === 0,
        errors: failureReasons,
        outputs: [],
        files_unverified: [],
      },
      correctness: {
        // Sample rows carry completion as a 0–100 percentage; results store it as
        // a 0.0–1.0 fraction.
        completion: row.completion / 100,
        ...(scored(row) ? { score: row.score as number } : {}),
        ...(skipped && failureReasons[0] ? { skipped_reason: failureReasons[0] } : {}),
        // Graded failures still carry narrative in agent_claim.errors; skipped
        // grades also mirror the primary reason onto skipped_reason.
        missing_required_files: [],
      },
      artifacts: { judge: "judge.json" },
    };
  });
}

function formatPercent(value: number) {
  return `${Number.isInteger(value) ? value.toFixed(0) : value.toFixed(1)}%`;
}

function formatCost(value: number | undefined) {
  return value === undefined ? "—" : "$" + value.toFixed(2);
}
