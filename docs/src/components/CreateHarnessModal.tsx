import { useCallback, useEffect } from "react";
import { navigatePopup, usePopupRoute } from "../hooks/usePopupHash";
import { CodeBlock, Section } from "./DetailModalParts";

// "Create a custom harness" popup — the harness twin of CreateBenchmarkModal.
// Triggered from any element marked [data-ch-open] (the CTA in the "Or create
// your own" section). Reuses the benchmark modal styles (`.bmodal*` + `.cb-*`).
//
// The open state is mirrored in the URL hash (see usePopupHash, #create-harness)
// so refreshing — or opening a shared link — with the popup open reopens it, and
// browser back/forward track it.
export function CreateHarnessModal() {
  const route = usePopupRoute();
  const open = route?.kind === "create-harness";

  const close = useCallback(() => navigatePopup(null, "replace"), []);

  useEffect(() => {
    const onTrigger = (e: Event) => {
      const target = e.target as HTMLElement | null;
      if (!target?.closest?.("[data-ch-open]")) return;
      navigatePopup({ kind: "create-harness" }, "push");
    };
    document.addEventListener("click", onTrigger);
    return () => document.removeEventListener("click", onTrigger);
  }, []);

  useEffect(() => {
    if (!open) return;
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    document.addEventListener("keydown", onEsc);
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", onEsc);
      document.body.style.overflow = prev;
    };
  }, [open, close]);

  return (
    <div
      className={"bmodal-back" + (open ? " open" : "")}
      aria-hidden={!open}
      onClick={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <div className="bmodal cb-modal" role="dialog" aria-modal="true" aria-labelledby="chTitle">
        <div className="bmodal-head">
          <div>
            <span className="hslug">skills/create-custom-harness</span>
            <div className="htitle" id="chTitle">
              How to create a custom harness
            </div>
          </div>
          <button className="bmodal-x" type="button" aria-label="Close" onClick={close}>
            ✕
          </button>
        </div>

        <div className="bmodal-body">
          <Section label="overview">
            <p>
              <code>antigravity</code>, <code>claude-code</code>, <code>codex</code>, <code>grok</code>,{" "}
              <code>kimicode</code>, <code>musecode</code>, and <code>opencode</code> are supported out of the box, plus shipped <code>cursor</code> and <code>deepseek</code> custom bundles. A <b>custom harness</b> lets you benchmark any other agent CLI — Kilo
              Code, Cline, an internal wrapper, or your own runner.
            </p>
            <p>
              You author a small bundle; Metabench builds it into the benchmark image, runs your CLI on the
              task, and grades the result with the same benchmark used for every other harness — so cost and
              completion line up side by side.
            </p>
          </Section>

          <Section label="harness anatomy">
            <p>A custom harness is a hand-authored bundle with three parts:</p>
            <ol className="cb-steps">
              <li>
                <div className="cb-step-head">
                  <b>Manifest</b>
                </div>
                <div className="cb-step-desc">
                  A <code>harness.json</code> with <code>type: "custom"</code> and a <code>command</code> — the
                  argv Metabench runs in the container. The task prompt is piped to your CLI's stdin, or
                  substituted for a <code>{"{{PROMPT}}"}</code> token. Optional <code>envFile</code> and
                  <code>authEnv</code> forward credentials; <code>allowHosts</code> opens egress under restricted
                  network modes.
                </div>
              </li>
              <li>
                <div className="cb-step-head">
                  <b>Image</b>
                </div>
                <div className="cb-step-desc">
                  A <code>Dockerfile</code> that builds <code>FROM ${"{"}BASE_IMAGE{"}"}</code> and installs your
                  CLI. Metabench layers it onto the benchmark's image, so the agent solves with the benchmark
                  toolchain and the judge runs the same image without your CLI.
                </div>
              </li>
              <li>
                <div className="cb-step-head">
                  <b>Result</b>
                </div>
                <div className="cb-step-desc">
                  Your CLI prints the Metabench completion JSON to stdout naming the files it produced. The
                  benchmark's judge grades those outputs — identical to every other harness.
                </div>
              </li>
            </ol>
          </Section>

          <Section label="optional - create custom harness skill">
            <div className="cb-dl">
              <p className="cb-dl-note">
                Install the <code>create-custom-harness</code> skill, then let an agent author the bundle.
              </p>
              <CodeBlock text="metabench harness install-skill" />
              <p className="cb-dl-note">Then prompt the agent:</p>
              <CodeBlock text="Create a custom Metabench harness for <your agent CLI> in this project" />
              <p className="cb-dl-note">Validate it — Metabench builds it and says hello to confirm it runs:</p>
              <CodeBlock text="metabench harness validate my-harness" />
            </div>
          </Section>
        </div>
      </div>
    </div>
  );
}
