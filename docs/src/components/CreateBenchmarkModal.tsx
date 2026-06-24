import { useEffect, useState } from "react";
import skillMarkdown from "../../../skills/create-benchmark/SKILL.md?raw";
import { CodeBlock, Section } from "./DetailModalParts";

// "Create a Benchmark" popup. Triggered from the hero CTA button
// (`#cb-trigger[data-cb-open]`). Reuses the benchmark modal styles (`.bmodal*`).
export function CreateBenchmarkModal() {
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);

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
              A metabench benchmark is a folder under <code>benchmarks/&lt;suite&gt;/&lt;task&gt;/</code>{" "}
              containing a <code>benchmark.json</code> manifest, a prompt, a Dockerfile, a starting workspace,
              and a <code>judge/</code> script that grades the agent's output. The runner builds the image,
              runs the harness, then runs the judge in a clean container to score completion, optional score,
              and cost.
            </p>
            <p>
              The bundled <strong>create-benchmark</strong> skill walks an AI agent (Claude Code, Codex,
              opencode) through scaffolding a new benchmark correctly — manifest schema, shell contracts,
              Docker isolation, network/sandbox, and validation. Download the skill below and install it into
              your agent, then ask it to scaffold a benchmark for your task.
            </p>
          </Section>

          <Section label="the workflow">
            <ol className="cb-steps">
              <li>
                <b>Pick a template</b> — copy the closest existing benchmark
                (<code>benchmarks/examples/sha256-node</code> for the simplest case).
              </li>
              <li>
                <b>Install the skill</b> into your agent (see the install command below), then ask it to
                scaffold <code>benchmarks/&lt;your-suite&gt;/&lt;your-task&gt;</code>.
              </li>
              <li>
                <b>Validate</b> with <code>./bin/metabench.js validate &lt;suite&gt;/&lt;task&gt;</code> and run
                the <code>echo</code> adapter to confirm the contract wiring scores 100%.
              </li>
              <li>
                <b>Run a real harness</b> — <code>metabench run --harness claude-code --benchmark …</code> —
                and read cost vs completion in the report.
              </li>
            </ol>
          </Section>

          <Section label="install the skill">
            <CodeBlock text={`# Clone metabench, then install the skill into Claude Code (global):\n./skills/install.sh\n\n# Or into this repo only (auto-loaded while working here):\n./skills/install.sh --project\n\n# Or into ~/.agents/skills for Cursor / Antigravity:\n./skills/install.sh --agents && /sync-skills`} />
          </Section>

          <Section label="download the skill (SKILL.md)">
            <div className="cb-dl">
              <p className="cb-dl-note">
                The skill file below is the same one shipped in this repo. Drop it into your agent's skills
                directory or share it with a teammate.
              </p>
              <div className="cb-dl-actions">
                <button className="btn btn--primary cb-dl-btn" type="button" onClick={() => downloadSkill(skillMarkdown)}>
                  ⬇ Download SKILL.md
                </button>
                <button className="btn btn--ghost mono cb-copy-btn" type="button" onClick={() => copySkill(skillMarkdown, setCopied)}>
                  {copied ? "copied" : "copy"}
                </button>
              </div>
              <details className="cb-preview">
                <summary>preview SKILL.md</summary>
                <CodeBlock text={skillMarkdown} />
              </details>
            </div>
          </Section>

          <Section label="smoke check">
            <CodeBlock text={`npm run build\n./bin/metabench.js validate <suite>/<task>\n./bin/metabench.js run --harness echo --benchmark <suite>/<task> --repeat 1`} />
          </Section>

          <p className="msrc">
            source · <b>skills/create-benchmark/SKILL.md</b>
          </p>
        </div>
      </div>
    </div>
  );
}

function downloadSkill(text: string) {
  const blob = new Blob([text], { type: "text/markdown;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = "SKILL.md";
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

function copySkill(text: string, setCopied: (v: boolean) => void) {
  navigator.clipboard?.writeText(text).then(() => {
    setCopied(true);
    setTimeout(() => setCopied(false), 1200);
  });
}
