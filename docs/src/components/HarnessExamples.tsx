import { useEffect } from "react";
import { HARNESS_EXAMPLES, type HarnessExample } from "../harnesses";
import { navigatePopup, usePopupRoute } from "../hooks/usePopupHash";
import { CodeBlock, Facts, Section } from "./DetailModalParts";
import { FileBrowser } from "./FileBrowser";

export function HarnessExamples() {
  const route = usePopupRoute();
  const openKey = route?.kind === "harness" ? route.key : null;
  const openHarness = (key: string) => navigatePopup({ kind: "harness", key }, "push");

  return (
    <section id="harnesses" className="harnesses">
      <div className="wrap">
        <div className="sec-head">
          <div>
            <span className="kicker">harnesses</span>
            <h2 style={{ marginTop: 14 }}>
              Run a <em>built-in</em> harness
            </h2>
          </div>
          <div className="sec-no">05</div>
        </div>

        <div className="benchlist-label">defaults · ready to run</div>
        <div className="benchlist harness-list">
          {HARNESS_EXAMPLES.map((card) => (
            <div
              key={card.key}
              className="bench harness-card reveal"
              role="button"
              tabIndex={0}
              aria-haspopup="dialog"
              onClick={() => openHarness(card.key)}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  openHarness(card.key);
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
              </div>
            </div>
          ))}
        </div>

        <div className="hintro reveal" style={{ margin: "40px 0 0" }}>
          <div className="benchlist-label" style={{ marginBottom: 12 }}>
            bring your own
          </div>
          <p>
            Point metabench at your local setup and it snapshots the whole harness — model, skills,
            plugins, and MCP servers — into a reusable profile you can benchmark. By default it scans{" "}
            <code>~</code> and creates every supported harness it finds; use <code>--from-dir</code> for a
            specific config dir (<code>--overwrite</code> to replace).
          </p>
          <div className="hquick" aria-label="local harness creation commands">
            <code>metabench harness create --from-local</code>
            <code>metabench harness create --from-dir ~/.claude</code>
          </div>
        </div>
      </div>

      <HarnessModal openKey={openKey} onClose={() => navigatePopup(null, "replace")} />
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

              {detail.files.length > 0 && (
                <Section label={`bundle files · ${detail.bundleRoot}`}>
                  <FileBrowser files={detail.files} />
                </Section>
              )}

              <Section label="harness contract · from current CLI behavior">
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
