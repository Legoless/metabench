import { useState } from "react";
import { BENCH_CARDS } from "../benchmarks";
import { BenchmarkModal } from "./BenchmarkModal";

export function Benchmarks() {
  const [openKey, setOpenKey] = useState<string | null>(null);

  return (
    <section id="benchmarks">
      <div className="wrap">
        <div className="sec-head">
          <div>
            <span className="kicker">what's in the suite</span>
            <h2 style={{ marginTop: 14 }}>
              The <em>benchmarks</em>
            </h2>
          </div>
          <div className="sec-no">06</div>
        </div>

        <div className="cb-cta">
          <button className="cb-cta-btn" type="button" data-cb-open>
            <span className="cb-cta-ico">＋</span>
            <span>
              <span className="cb-cta-title">Create a custom benchmark</span>
              <span className="cb-cta-sub">scaffold a new task with the create-benchmark skill</span>
            </span>
          </button>
        </div>

        <div className="benchlist-label">examples · shipped in this repo</div>

        <div className="benchlist">
          {BENCH_CARDS.map((card) => (
            <div
              key={card.key}
              className={"bench reveal" + (card.featured ? " bench--feature" : "")}
              role="button"
              tabIndex={0}
              aria-haspopup="dialog"
              onClick={() => setOpenKey(card.key)}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  setOpenKey(card.key);
                }
              }}
            >
              <div className="bmain">
                <div className="bname">
                  {card.name}
                  {card.featured && <span className="stamp">sample</span>}
                </div>
                <div className="bdesc">{card.desc}</div>
              </div>
              <div className="btags">
                {card.tags.map((t, i) => (
                  <span key={i} className={"btag" + (t.kind ? " " + t.kind : "")}>
                    {t.label}
                  </span>
                ))}
              </div>
            </div>
          ))}
        </div>
      </div>

      <BenchmarkModal openKey={openKey} onClose={() => setOpenKey(null)} />
    </section>
  );
}
