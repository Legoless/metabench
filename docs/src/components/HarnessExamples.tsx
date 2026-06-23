import { useEffect, useState } from "react";
import { HARNESS_EXAMPLES, type HarnessExample } from "../harnesses";
import { CodeBlock, Facts, Section } from "./DetailModalParts";
import { FileBrowser } from "./FileBrowser";

export function HarnessExamples() {
  const [openKey, setOpenKey] = useState<string | null>(null);

  return (
    <section id="harnesses" className="harnesses">
      <div className="wrap">
        <div className="sec-head">
          <div>
            <span className="kicker">local harness profiles</span>
            <h2 style={{ marginTop: 14 }}>
              Create your own harness from your <em>local setup</em>
            </h2>
          </div>
          <div className="sec-no">05</div>
        </div>

        <div className="hintro reveal">
          <p>
            If Codex, Claude Code, or opencode already works on your machine, Metabench can copy the portable
            settings into a named harness profile. That profile becomes another <code>--harness</code> value, so your
            everyday agent setup can run against the same benchmark matrix.
          </p>
          <div className="hquick" aria-label="local harness creation commands">
            <code>./bin/metabench.js harness --create codex-local --from-local ~/.codex</code>
            <code>./bin/metabench.js harness --create --from-local</code>
          </div>
          <p>
            Profiles live under <code>~/.metabench/harnesses/&lt;name&gt;</code> or{" "}
            <code>$METABENCH_HOME/harnesses/&lt;name&gt;</code>. The auto-detect form creates profiles for local{" "}
            <code>.claude</code>, <code>.codex</code>, and opencode configs it finds.
          </p>
        </div>

        <div className="benchlist harness-list">
          {HARNESS_EXAMPLES.map((card) => (
            <div
              key={card.key}
              className="bench harness-card reveal"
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
                <div className="bname">{card.name}</div>
                <div className="bdesc">{card.desc}</div>
              </div>
              <div className="btags">
                {card.tags.map((tag, i) => (
                  <span key={i} className={"btag" + (tag.kind ? " " + tag.kind : "")}>
                    {tag.label}
                  </span>
                ))}
                <span className="bopen">open ↗</span>
              </div>
            </div>
          ))}
        </div>
      </div>

      <HarnessModal openKey={openKey} onClose={() => setOpenKey(null)} />
    </section>
  );
}

function HarnessModal({ openKey, onClose }: { openKey: string | null; onClose: () => void }) {
  const detail: HarnessExample | null = openKey ? HARNESS_EXAMPLES.find((h) => h.key === openKey) ?? null : null;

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
      <div className="bmodal" role="dialog" aria-modal="true" aria-labelledby="hmodalTitle">
        <div className="bmodal-head">
          <div>
            <span className="hslug">{detail?.slug}</span>
            <div className="htitle" id="hmodalTitle">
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
                {detail.chips.map((chip, i) => (
                  <span key={i} className={"btag" + (chip[0] ? " " + chip[0] : "")}>
                    {chip[1]}
                  </span>
                ))}
              </div>

              <Section label="when to use it">
                <p>{detail.summary}</p>
              </Section>

              <Section label="create and run">
                <CodeBlock text={detail.commands} />
              </Section>

              <Section label={`bundle files · ${detail.bundleRoot}`}>
                <FileBrowser files={detail.files} />
              </Section>

              <Section label="bundle contract · from current CLI behavior">
                <Facts facts={detail.facts} />
              </Section>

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
