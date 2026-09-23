import { useCallback, useEffect } from "react";
import { navigatePopup, usePopupRoute } from "../hooks/usePopupHash";
import { CodeBlock, Section } from "./DetailModalParts";

// "Create a Benchmark" popup. Triggered from the hero CTA button
// (`#cb-trigger[data-cb-open]`). Reuses the benchmark modal styles (`.bmodal*`).
//
// The open state is mirrored in the URL hash (see usePopupHash) so refreshing —
// or opening a shared link — with the popup open reopens it, and browser
// back/forward track it.
export function CreateBenchmarkModal() {
  const route = usePopupRoute();
  const open = route?.kind === "create";

  const close = useCallback(() => navigatePopup(null, "replace"), []);

  // Open when any element marked [data-cb-open] is clicked (hero CTA, the big
  // button above the benchmark examples, etc.), and record it in the hash.
  useEffect(() => {
    const onTrigger = (e: Event) => {
      const target = e.target as HTMLElement | null;
      if (!target?.closest?.("[data-cb-open]")) return;
      navigatePopup({ kind: "create" }, "push");
    };
    document.addEventListener("click", onTrigger);
    return () => document.removeEventListener("click", onTrigger);
  }, []);

  // Esc to close + lock body scroll while open (same pattern as BenchmarkModal).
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
      <div className="bmodal cb-modal" role="dialog" aria-modal="true" aria-labelledby="cbTitle">
        <div className="bmodal-head">
          <div>
            <span className="hslug">skills/create-benchmark</span>
            <div className="htitle" id="cbTitle">
              How to create a benchmark
            </div>
          </div>
          <button className="bmodal-x" type="button" aria-label="Close" onClick={close}>
            ✕
          </button>
        </div>

        <div className="bmodal-body">
          <Section label="overview">
            <p>
              A benchmark is a coding task you want agents to solve — fix a bug, write an algorithm, or match a
              fixture.
            </p>
            <p>
              Metabench runs an agent on the task in a clean Docker container, grades the result, and reports
              how well it did alongside the time, tokens, and cost it took.
            </p>
          </Section>

          <Section label="benchmark anatomy">
            <p>A benchmark needs only three things:</p>
            <ol className="cb-steps">
              <li>
                <div className="cb-step-head">
                  <b>Environment</b>
                </div>
                <div className="cb-step-desc">
                  A <code>Dockerfile</code> pins the language toolchain and system packages used to build and
                  grade the task. Optionally set <code>workspace.type</code> to <code>git</code> to seed the
                  starting workspace from a repository, with history stripped, squashed, or kept.
                </div>
              </li>
              <li>
                <div className="cb-step-head">
                  <b>Task</b>
                </div>
                <div className="cb-step-desc">
                  The prompt tells the agent what to do; the workspace holds the files it may edit or the
                  inputs it must transform. The manifest names the expected outputs.
                </div>
              </li>
              <li>
                <div className="cb-step-head">
                  <b>Judge</b>
                </div>
                <div className="cb-step-desc">
                  Trusted code checks the generated output against fixtures, reference behavior, or
                  deterministic rules, then writes <code>completion</code> as a 0.0–1.0 fraction and an optional{" "}
                  <code>score</code>.
                </div>
              </li>
            </ol>
          </Section>

          <Section label="optional - create benchmark skill">
            <div className="cb-dl">
              <p className="cb-dl-note">
                Install the <code>create-benchmark</code> skill, then let an agent scaffold the folder.
              </p>
              <CodeBlock text="metabench benchmark install-skill" />
              <p className="cb-dl-note">Then prompt the agent:</p>
              <CodeBlock text="Create a Metabench benchmark in this project from the current conversation" />
            </div>
          </Section>
        </div>
      </div>
    </div>
  );
}
