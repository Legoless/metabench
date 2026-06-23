import { useEffect } from "react";
import { BENCH_DETAIL, type BenchDetail, type Vector } from "../benchmarks";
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

              {detail.vectors && detail.vectors.length > 0 && (
                <Section label="parity test vectors · parity-fixtures.json">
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
