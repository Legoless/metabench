import { useEffect, useState } from "react";
import { CodeBlock, Section } from "./DetailModalParts";

// "Create a Benchmark" popup. Triggered from the hero CTA button
// (`#cb-trigger[data-cb-open]`). Reuses the benchmark modal styles (`.bmodal*`).
export function CreateBenchmarkModal() {
  const [open, setOpen] = useState(false);

  // Open when any element marked [data-cb-open] is clicked (hero CTA, the
  // big button above the benchmark examples, etc.).
  useEffect(() => {
    const onTrigger = (e: Event) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest?.("[data-cb-open]")) setOpen(true);
    };
    document.addEventListener("click", onTrigger);
    return () => document.removeEventListener("click", onTrigger);
  }, []);

  // Esc to close + lock body scroll while open (same pattern as BenchmarkModal).
  useEffect(() => {
    if (!open) return;
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("keydown", onEsc);
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", onEsc);
      document.body.style.overflow = prev;
    };
  }, [open]);

  const close = () => setOpen(false);

  return (
    <div
      className={"bmodal-back" + (open ? " open" : "")}
      aria-hidden={!open}
      onClick={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <div className="bmodal" role="dialog" aria-modal="true" aria-labelledby="cbTitle">
        <div className="bmodal-head">
          <div>
            <span className="hslug">skills/create-benchmark</span>
            <div className="htitle" id="cbTitle">
              Create a benchmark
            </div>
          </div>
          <button className="bmodal-x" type="button" aria-label="Close" onClick={close}>
            ✕
          </button>
        </div>

        <div className="bmodal-body">
          <Section label="overview">
            <p>
              A metabench benchmark starts from a concrete task you want agents to solve: a bug report, an
              algorithm spec, a visual fixture, a coding exercise, or a task adapted from another benchmark
              suite. Metabench packages that task as a reproducible folder under{" "}
              <code>benchmarks/&lt;suite&gt;/&lt;task&gt;/</code>.
            </p>
            <p>
              The folder defines what the agent sees, where it runs, and how correctness is judged. The runner
              builds the Docker image, gives the harness only the prompt and workspace inputs, then runs the
              judge in a clean container. Reports combine the judge result with wall-clock time, tokens, and cost.
            </p>
          </Section>

          <Section label="benchmark anatomy">
            <p>A benchmark needs only three things:</p>
            <ol className="cb-steps">
              <li>
                <b>Environment</b> — a <code>Dockerfile</code> pins the language toolchain and system packages
                used to build and grade the task. Optionally seed the starting workspace from a Git repo
                (<code>workspace_repo</code>), with history stripped, squashed, or kept.
              </li>
              <li>
                <b>Task</b> — the prompt tells the agent what to do; the workspace holds the files it may edit
                or the inputs it must transform. The manifest names the expected outputs.
              </li>
              <li>
                <b>Judge</b> — trusted code checks the generated output against fixtures, reference behavior,
                or deterministic rules, then writes <code>completion</code> (0–100%) and an optional{" "}
                <code>score</code>.
              </li>
            </ol>
          </Section>

          <Section label="optional scaffold skill">
            <div className="cb-dl">
              <p className="cb-dl-note">
                Optional: install the <code>create-benchmark</code> skill, then let an agent scaffold the folder.
              </p>
              <CodeBlock text="metabench benchmark install-skill" />
              <p className="cb-dl-note">Then prompt the agent:</p>
              <CodeBlock text="Create a metabench benchmark in this project from the current conversation" />
            </div>
          </Section>

          <p className="msrc">
            source · <b>skills/create-benchmark/SKILL.md</b>
          </p>
        </div>
      </div>
    </div>
  );
}
