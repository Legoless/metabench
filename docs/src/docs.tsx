import { StrictMode, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";
import "./docs.css";

type ReferenceSlug =
  | "benchmark-json"
  | "harness-json"
  | "run-json"
  | "judge-json"
  | "report-json";
type TutorialSlug =
  | "tutorial-run"
  | "tutorial-compare"
  | "tutorial-benchmark"
  | "tutorial-judge"
  | "tutorial-harness";
type Page = "overview" | "prerequisites" | "docker" | "commands" | "tutorials" | "troubleshooting" | "reference" | ReferenceSlug | TutorialSlug;

// Each reference topic is its own page under /docs/reference/<slug>/.
const REFERENCE_TOPICS: Array<{ slug: ReferenceSlug; label: string; description: string }> = [
  { slug: "benchmark-json", label: "benchmark.json", description: "Benchmark manifest fields and defaults." },
  { slug: "harness-json", label: "harness.json", description: "Built-in harness behavior, authentication, and profile fields." },
  { slug: "run-json", label: "run.json", description: "Harness-run metadata and canonical token/cost metrics." },
  { slug: "judge-json", label: "judge.json", description: "Exact judge output written to METABENCH_OUT for one repeat." },
  { slug: "report-json", label: "report.json", description: "Merged report entries the viewer derives charts from." },
];

const TUTORIAL_TOPICS: Array<{ slug: TutorialSlug; id: string; label: string; description: string }> = [
  {
    slug: "tutorial-run",
    id: "run",
    label: "Run benchmarks",
    description: "Run one benchmark with one harness, then compare that task across several harnesses.",
  },
  {
    slug: "tutorial-compare",
    id: "compare",
    label: "Compare harnesses",
    description: "Run one benchmark through two harnesses and read the report.",
  },
  {
    slug: "tutorial-benchmark",
    id: "benchmark",
    label: "Create a benchmark",
    description: "Build a minimal task from prompt to validated result.",
  },
  {
    slug: "tutorial-judge",
    id: "judge",
    label: "Write a judge",
    description: "Turn observable behavior into an isolated completion result.",
  },
  {
    slug: "tutorial-harness",
    id: "harness",
    label: "Add a harness",
    description: "Add a named built-in CLI profile or bundle another agent CLI, including authentication.",
  },
];

// Directory of each page relative to the docs root (/docs/); reference topics
// nest one level deeper under reference/.
const PAGE_DIR: Record<Page, string> = {
  overview: "",
  prerequisites: "prerequisites",
  docker: "docker",
  commands: "commands",
  tutorials: "tutorials",
  troubleshooting: "troubleshooting",
  "tutorial-run": "tutorials/run",
  "tutorial-compare": "tutorials/compare",
  "tutorial-benchmark": "tutorials/benchmark",
  "tutorial-judge": "tutorials/judge",
  "tutorial-harness": "tutorials/harness",
  reference: "reference",
  "benchmark-json": "reference/benchmark-json",
  "harness-json": "reference/harness-json",
  "run-json": "reference/run-json",
  "judge-json": "reference/judge-json",
  "report-json": "reference/report-json",
};

const page = readPage();

interface FieldRow {
  field: string;
  need: string;
  defaultValue: string;
  children: ReactNode;
  // When set, this field is an object; its keys render nested beneath it.
  fields?: FieldRow[];
}

interface CommandCard {
  usage: string;
  children: ReactNode;
  rows?: FieldRow[];
}

interface TocGroup {
  title: string;
  links: Array<{ href: string; label: string; page: Page }>;
}

function readPage(): Page {
  const value = document.body.dataset.docPage ?? "";
  return value in PAGE_DIR ? (value as Page) : "overview";
}

function pageDepth(dir: string): number {
  return dir === "" ? 0 : dir.split("/").length;
}

// Relative URL from the active page to another docs page.
function hrefTo(target: Page): string {
  if (target === page) return "./";
  const up = "../".repeat(pageDepth(PAGE_DIR[page]));
  const dir = PAGE_DIR[target];
  return `${up}${dir ? `${dir}/` : ""}` || "./";
}

// Relative URL to the site root (the landing page one level above /docs/).
function homeHref(): string {
  return "../".repeat(pageDepth(PAGE_DIR[page]) + 1);
}

function CodeBlock({ children }: { children: string }) {
  return (
    <pre className="doc-code">
      <code>{children}</code>
    </pre>
  );
}

function docsToc(): TocGroup[] {
  const link = (target: Page, id: string): string =>
    target === page ? `#${id}` : `${hrefTo(target)}#${id}`;
  return [
    {
      title: "Start",
      links: [
        { href: link("prerequisites", "prerequisites"), label: "Prerequisites", page: "prerequisites" },
        { href: link("overview", "quick-start"), label: "Install", page: "overview" },
        { href: link("docker", "docker-isolation"), label: "Docker isolation", page: "docker" },
        { href: link("commands", "commands"), label: "Commands", page: "commands" },
        { href: link("troubleshooting", "troubleshooting"), label: "Troubleshooting", page: "troubleshooting" },
      ],
    },
    {
      title: "Tutorials",
      links: TUTORIAL_TOPICS.map((t) => ({ href: link(t.slug, t.id), label: t.label, page: t.slug })),
    },
    {
      title: "Reference",
      links: REFERENCE_TOPICS.map((t) => ({ href: link(t.slug, t.slug), label: t.label, page: t.slug })),
    },
  ];
}

function FieldTable({ rows }: { rows: FieldRow[] }) {
  return (
    <div className="doc-field-list">
      {rows.map((row) => (
        <div className="doc-field-row" key={row.field}>
          <div className="doc-field-key">
            <code>{row.field}</code>
            <span>{row.need}</span>
            {row.fields ? <span className="doc-field-obj">object</span> : null}
          </div>
          <div className="doc-field-copy">
            <b>Default: {row.defaultValue}</b>
            <p>{row.children}</p>
            {row.fields ? (
              <div className="doc-subfield-list">
                {row.fields.map((sub) => (
                  <div className="doc-subfield" key={sub.field}>
                    <div className="doc-subfield-head">
                      <code>{sub.field}</code>
                      <span>{sub.need}</span>
                      <b>Default: {sub.defaultValue}</b>
                    </div>
                    <p>{sub.children}</p>
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        </div>
      ))}
    </div>
  );
}

function CommandCards({ cards }: { cards: CommandCard[] }) {
  return (
    <div className="doc-command-list">
      {cards.map((card) => (
        <article className="doc-command-card" key={card.usage}>
          <div className="doc-command-head">
            <code>{card.usage}</code>
            <p>{card.children}</p>
          </div>
          {card.rows && (
            <div className="doc-option-list">
              {card.rows.map((row) => (
                <div className="doc-option-row" key={`${card.usage}-${row.field}`}>
                  <div className="doc-option-key">
                    <code>{row.field}</code>
                    <span>{row.need}</span>
                  </div>
                  <div className="doc-option-copy">
                    <b>Default: {row.defaultValue}</b>
                    <p>{row.children}</p>
                  </div>
                </div>
              ))}
            </div>
          )}
        </article>
      ))}
    </div>
  );
}

function DocsHeader() {
  return (
    <header className="doc-header">
      <a className="doc-brand" href={homeHref()}>
        metabench
      </a>
      <nav className="doc-topnav" aria-label="Docs">
        <a href="https://github.com/Legoless/metabench" target="_blank" rel="noreferrer">
          GitHub
        </a>
      </nav>
    </header>
  );
}

function DocsShell({ children }: { children: ReactNode }) {
  const groups = docsToc();
  return (
    <>
      <DocsHeader />
      <main className="doc-shell">
        <aside className="doc-sidebar" aria-label="Table of contents">
          <span>Table of contents</span>
          {groups.map((group) => (
            <div className="doc-toc-group" key={group.title}>
              <b>{group.title}</b>
              {group.links.map((item) => (
                <a
                  aria-current={item.page === page ? "page" : undefined}
                  className={item.page === page ? "active" : ""}
                  key={item.href}
                  href={item.href}
                >
                  {item.label}
                </a>
              ))}
            </div>
          ))}
        </aside>
        <div className="doc-content">{children}</div>
      </main>
      <footer>
        <nav className="wrap footer-links doc-footer-links" aria-label="Footer">
          <a className="footer-link" href={homeHref()}>
            Back to home
          </a>
          <a className="footer-link" href="https://github.com/Legoless/metabench" target="_blank" rel="noreferrer">
            GitHub
          </a>
          <a
            className="footer-link"
            href="https://github.com/Legoless/metabench/blob/main/THIRD-PARTY-NOTICES.md"
            target="_blank"
            rel="noreferrer"
          >
            Third-party notices
          </a>
        </nav>
      </footer>
    </>
  );
}

function PageIntro({ kicker, title, text }: { kicker: string; title: string; text?: string }) {
  return (
    <section className="doc-hero">
      <span className="kicker">{kicker}</span>
      <h1>{title}</h1>
      {text ? <p>{text}</p> : null}
    </section>
  );
}

function OverviewPage() {
  return (
    <DocsShell>
      <PageIntro
        kicker="docs"
        title="Benchmark agents on real tasks."
        text="Run a harness, grade the output cleanly, and compare completion, score, and cost."
      />

      <section id="quick-start" className="doc-section">
        <h2>Install</h2>
        <p>Install the CLI from npm and run one small benchmark first.</p>
        <CodeBlock>{`npm install -g metabench
metabench benchmark list
metabench harness list
metabench run --harness codex --benchmark examples/sha256-node`}</CodeBlock>
        <h3>Install From Source</h3>
        <p>Use the checkout path when you are working on Metabench itself.</p>
        <CodeBlock>{`git clone https://github.com/Legoless/metabench.git
cd metabench
npm install
npm run build
npm link
metabench run --harness codex --benchmark examples/sha256-node`}</CodeBlock>
      </section>
    </DocsShell>
  );
}

function tutorialTitle(slug: TutorialSlug): string {
  return TUTORIAL_TOPICS.find((t) => t.slug === slug)?.label ?? "Tutorial";
}

function TutorialsIndexPage() {
  return (
    <DocsShell>
      <PageIntro
        kicker="tutorials"
        title="Tutorials"
        text="Start by running one benchmark, then expand to comparisons and authoring when you need more control."
      />

      <section className="doc-section">
        <p>
          Complete the <a href={`${hrefTo("overview")}#quick-start`}>install</a> and{" "}
          <a href={hrefTo("prerequisites")}>prerequisites</a> first.
        </p>
        <ol className="doc-list">
          {TUTORIAL_TOPICS.map((t) => (
            <li key={t.slug}>
              <a href={hrefTo(t.slug)}>{t.label}</a>
              <span>{t.description}</span>
            </li>
          ))}
        </ol>
      </section>
    </DocsShell>
  );
}

function TutorialPage() {
  if (
    page !== "tutorial-run" &&
    page !== "tutorial-compare" &&
    page !== "tutorial-benchmark" &&
    page !== "tutorial-judge" &&
    page !== "tutorial-harness"
  ) {
    return <TutorialsIndexPage />;
  }

  return (
    <DocsShell>
      <PageIntro
        kicker="tutorials"
        title={tutorialTitle(page)}
        text={TUTORIAL_TOPICS.find((topic) => topic.slug === page)?.description}
      />

      {page === "tutorial-run" && (
        <section id="run" className="doc-section">
          <h2>Run one task, then make it a matrix</h2>
          <p>
            A Metabench run pairs a harness with a benchmark. Start with one pair so failures are easy to diagnose,
            then repeat <code>--harness</code> to run the same task through multiple configured agents.
          </p>

          <h3>1. Check what is available</h3>
          <CodeBlock>{`docker info
metabench benchmark list
metabench harness list`}</CodeBlock>
          <p>
            Docker must be running. Use the bundled <code>examples/sha256-node</code> benchmark for this tutorial and
            choose harnesses that are authenticated on your machine.
          </p>

          <h3>2. Run one benchmark</h3>
          <CodeBlock>{`metabench run \\
  --harness codex \\
  --benchmark examples/sha256-node \\
  --results-dir results/first-run`}</CodeBlock>
          <div className="doc-columns">
            <article>
              <span>one harness</span>
              <p><code>codex × sha256-node</code> produces one result lane.</p>
            </article>
            <article>
              <span>output</span>
              <p>Run, judge, and summary artifacts land beneath <code>results/first-run/</code>.</p>
            </article>
          </div>

          <h3>3. Run the same benchmark with multiple harnesses</h3>
          <CodeBlock>{`metabench run \\
  --harness codex \\
  --harness claude-code \\
  --benchmark examples/sha256-node \\
  --results-dir results/multi-harness`}</CodeBlock>
          <p>
            Each repeated <code>--harness</code> adds a matrix lane. Both harnesses receive the same prompt, starting
            workspace, benchmark image, judge, and network policy; only the configured harness changes.
          </p>

          <h3>4. Open the report</h3>
          <CodeBlock>{`metabench report view results/multi-harness/report`}</CodeBlock>
          <p>
            Compare completion first, then cost and any benchmark-specific score. One run per combination is a smoke
            test: agents are stochastic, so add <code>--repeats</code> (up to 100) when you need more observations.
          </p>
          <CodeBlock>{`metabench run \\
  --harness codex \\
  --harness claude-code \\
  --benchmark examples/sha256-node \\
  --repeats 5 \\
  --results-dir results/multi-harness`}</CodeBlock>
          <p>
            Next: <a href={hrefTo("tutorial-compare")}>read a fair comparison</a> or learn how the{" "}
            <a href={hrefTo("docker")}>two Docker rooms stay isolated</a>.
          </p>
        </section>
      )}

      {page === "tutorial-compare" && (
        <section id="compare" className="doc-section">
          <h2>Run one fair comparison</h2>
          <p>
            A comparison is fair only when every harness receives the same benchmark. This matrix runs Codex and
            Claude Code once each against the bundled Node.js example. It compares the complete configured profiles —
            CLI, model, and settings — rather than the CLIs in isolation.
          </p>

          <h3>1. Check the prerequisites</h3>
          <p>
            Docker must be running. Metabench checks shell exports, then the current directory's <code>.env</code>,
            then each CLI's standard file-backed login; Codex, Grok, and Muse Code check their file-backed login first. Codex uses
            {" "}<code>~/.codex/auth.json</code> and otherwise falls back to <code>OPENAI_API_KEY</code> or{" "}
            <code>CODEX_ACCESS_TOKEN</code>; Claude Code accepts <code>ANTHROPIC_API_KEY</code> or{" "}
            <code>CLAUDE_CODE_OAUTH_TOKEN</code>. Do not commit <code>.env</code>.
          </p>
          <CodeBlock>{`docker info
metabench harness list
metabench benchmark list`}</CodeBlock>

          <h3>2. Run the matrix</h3>
          <CodeBlock>{`metabench run \\
  --harness codex \\
  --harness claude-code \\
  --benchmark examples/sha256-node \\
  --results-dir results/tutorial-compare`}</CodeBlock>
          <p>
            Repeating <code>--harness</code> selects matrix mode. Metabench runs both combinations and writes the
            report to <code>results/tutorial-compare/report/report.json</code>; no separate merge is needed.
          </p>

          <h3>3. Open the report</h3>
          <CodeBlock>{`metabench report view results/tutorial-compare/report`}</CodeBlock>
          <p>The command prints a local URL and keeps the viewer running until you press <code>Ctrl+C</code>.</p>

          <h3>4. Read the result</h3>
          <ul className="doc-list">
            <li><code>Completion</code> is the judge's correctness fraction. Compare this first.</li>
            <li><code>Cost</code> shows time, token usage, and priced USD when the harness reports tokens.</li>
            <li><code>Score</code> appears only when that benchmark defines a meaningful extra metric.</li>
          </ul>
          <p>
            One run is a smoke test, not a stable ranking. Rerun with <code>--repeats 5</code> (up to 100) to collect
            more results, keeping the benchmark, model, profile, and network policy fixed. Use{" "}
            <code>metabench report merge</code> only to combine previously saved runs.
          </p>
          <p>
            Next: <a href={hrefTo("tutorial-benchmark")}>create a benchmark</a> for your own task.
          </p>
        </section>
      )}

      {page === "tutorial-benchmark" && (
        <section id="benchmark" className="doc-section">
          <h2>Build the smallest complete benchmark</h2>
          <p>
            A benchmark combines the task prompt, the agent's starting workspace, a Docker toolchain, and an
            independent judge. This example asks the agent to create one text file and grades its exact content.
          </p>

          <h3>1. Create the folder</h3>
          <CodeBlock>{`mkdir -p .metabench/benchmarks/tutorial/hello/workspace \\
  .metabench/benchmarks/tutorial/hello/judge`}</CodeBlock>
          <div className="doc-file-grid">
            <code>benchmark.json</code>
            <code>prompt.md</code>
            <code>workspace/</code>
            <code>judge/run.sh</code>
            <code>Dockerfile</code>
          </div>
          <p>
            Metabench discovers project tasks under <code>.metabench/benchmarks/&lt;suite&gt;/&lt;task&gt;/</code>. The
            directory names must match the manifest's <code>suite</code> and <code>id</code>.
          </p>

          <h3>2. Define the task</h3>
          <h4>benchmark.json</h4>
          <CodeBlock>{`{
  "suite": "tutorial",
  "id": "hello",
  "title": "Write a hello file",
  "description": "Creates one file with exact text.",
  "output": { "files": ["answer.txt"] }
}`}</CodeBlock>
          <p>
            <code>output.files</code> is the trust boundary: only <code>answer.txt</code> crosses from the agent's Room A
            workspace into the clean Room B grading workspace. The prompt, workspace, judge command, and Dockerfile
            use their default paths, so the manifest does not repeat them.
          </p>

          <h4>prompt.md</h4>
          <CodeBlock>{`Create a file named answer.txt in the workspace root.
It must contain the word hello followed by one newline and no other content.`}</CodeBlock>

          <h4>Dockerfile</h4>
          <CodeBlock>{`FROM debian:bookworm-slim`}</CodeBlock>
          <p>
            The same benchmark image supplies the task's toolchain to the agent and the judge. Choose a versioned base
            image that contains everything the submitted output and judge need.
          </p>

          <h3>3. Add the judge</h3>
          <h4>judge/run.sh</h4>
          <CodeBlock>{`#!/usr/bin/env bash
set -euo pipefail

workspace="\${METABENCH_WORKSPACE:?METABENCH_WORKSPACE is required}"
out="\${METABENCH_OUT:?METABENCH_OUT is required}"
answer="$workspace/answer.txt"

completion=0
if [[ -f "$answer" ]] && cmp -s "$answer" <(printf 'hello\\n'); then
  completion=1
fi

printf '{"completion":%s}\\n' "$completion" > "$out"`}</CodeBlock>
          <p>
            A wrong or missing answer writes <code>completion: 0</code> and still exits cleanly. A broken judge exits
            non-zero. Metabench runs this script in Room B, where the agent cannot change it.
          </p>

          <h3>4. Validate, then run</h3>
          <CodeBlock>{`chmod +x .metabench/benchmarks/tutorial/hello/judge/run.sh
metabench benchmark validate tutorial/hello --deep
metabench run --harness codex --benchmark tutorial/hello`}</CodeBlock>
          <p>
            Validation checks the manifest, paths, executable judge, and basic isolation rules. A successful run
            reports <code>100%</code> completion when the harness creates the requested file.
          </p>
          <p>
            Next: <a href={hrefTo("tutorial-judge")}>write a judge</a> for real behavior and edge cases, or inspect the
            full <a href={hrefTo("benchmark-json")}>benchmark.json reference</a>.
          </p>
        </section>
      )}

      {page === "tutorial-judge" && (
        <section id="judge" className="doc-section">
          <h2>Grade observable behavior</h2>
          <p>
            A judge answers one question: how much of the task did this output complete? Test files, commands, and
            behavior the prompt promises. Avoid implementation-shape checks unless the task explicitly requires a
            particular edit.
          </p>

          <h3>1. Use the Room B contract</h3>
          <ul className="doc-list">
            <li><code>$METABENCH_WORKSPACE</code> is the grading workspace. By default, only declared outputs are overlaid; <code>output.includeWorkspace</code> opts into the full agent workspace.</li>
            <li><code>$METABENCH_OUT</code> is the file where the judge must write its JSON result.</li>
            <li><code>/benchmark</code> is the read-only benchmark directory containing the judge.</li>
            <li><code>judge/run.sh</code> must grade the declared output and be executable. Build or run it when it is code.</li>
          </ul>
          <p>
            If the benchmark contains <code>judge/fixtures.json</code> or the suite contains
            {" "}<code>_shared/parity-fixtures.json</code>, Metabench mounts an answers-stripped copy read-only and exposes
            its path as <code>$METABENCH_INPUTS</code>. That copy holds inputs only: every key whose name starts with
            {" "}<code>expected</code> is removed, recursively, because Room B runs the agent's own code. The grader reads
            expected values from the full fixture file under <code>/benchmark</code> (for example
            {" "}<code>/benchmark/judge/fixtures.json</code>). Never assign <code>METABENCH_INPUTS</code> in a judge script;
            {" "}<code>benchmark validate</code> rejects it. Room A never receives the fixture file. This is a local mount
            boundary: committed fixtures are public data (in git and in the npm package), so secret cases must live
            outside both and be injected only during grading.
          </p>

          <h3>2. Start with a binary result</h3>
          <p>
            The <a href={hrefTo("tutorial-benchmark")}>hello benchmark</a> includes a complete <code>judge/run.sh</code>.
            It checks the declared output and writes only the required field:
          </p>
          <CodeBlock>{`{"completion":1}`}</CodeBlock>
          <p>
            <code>completion</code> is required and ranges from <code>0</code> to <code>1</code>. For independent checks,
            use <code>passed / total</code> so partial work receives partial credit. Add <code>score</code> only when the
            benchmark has a separate deterministic metric; <code>duration</code> is optional.
          </p>

          <h3>3. Check both outcomes</h3>
          <CodeBlock>{`tmp="$(mktemp -d)"
printf 'hello\\n' > "$tmp/answer.txt"
METABENCH_WORKSPACE="$tmp" METABENCH_OUT="$tmp/judge.json" \\
  .metabench/benchmarks/tutorial/hello/judge/run.sh
cat "$tmp/judge.json"
rm -rf "$tmp"`}</CodeBlock>
          <p>
            The result should be <code>{'{"completion":1}'}</code>. Repeat with the wrong text and confirm it writes
            {" "}<code>completion: 0</code> while the script still exits zero.
          </p>

          <h3>4. Keep failure meanings separate</h3>
          <ul className="doc-list">
            <li>An incorrect solution writes a lower completion and exits zero.</li>
            <li>A judge that cannot build, run, or grade exits non-zero; Metabench records completion zero.</li>
            <li>A judge that exits zero but writes missing or invalid JSON is an infrastructure error.</li>
          </ul>

          <h3>5. Scale to real tasks</h3>
          <p>
            Keep grading cases in a recognized fixture file and calculate completion from independent checks. When the
            output is runnable code, build and run it inside <code>judge/run.sh</code>. Finish with{" "}
            <code>metabench benchmark validate tutorial/hello --deep</code>, then run the benchmark end to end.
          </p>
          <p>
            A judge must be deterministic: the same output must always get the same verdict. Add{" "}
            <code>--verify-judge</code> to a run while you author or change a judge. It grades every repeat twice and
            fails when the two verdicts differ.
          </p>
          <CodeBlock>{`metabench run --harness codex --benchmark tutorial/hello --verify-judge`}</CodeBlock>
          <p>
            See the <a href={hrefTo("judge-json")}>judge.json reference</a> for the exact result schema.
          </p>
        </section>
      )}

      {page === "tutorial-harness" && (
        <section id="harness" className="doc-section">
          <h2>Add the right kind of harness</h2>
          <p>
            A harness is the agent CLI and its configuration. Add a named profile when the CLI is already supported;
            add a custom bundle only when you need a different CLI. Both paths run in the same isolated Room A and use
            the same benchmark and judge pipeline.
          </p>

          <h3>1. Choose a path</h3>
          <div className="doc-columns">
            <article>
              <h4>Built-in CLI profile</h4>
              <p>
                Choose <code>antigravity</code>, <code>claude-code</code>, <code>codex</code>, <code>grok</code>,{" "}
                <code>kimicode</code>, <code>musecode</code>, or <code>opencode</code>{" "}
                when you only need a stable name for settings that CLI supports. Kimi Code profiles accept a model,
                API base URL, provider type, version, allowlisted hosts, auth environment names, and extra arguments;
                extension and config fields are rejected. Use <code>metabench harness create</code>.
              </p>
            </article>
            <article>
              <h4>Custom CLI bundle</h4>
              <p>
                Choose <code>custom</code> for any other agent CLI. Author a <code>harness.json</code> and
                <code>Dockerfile</code> by hand; <code>harness create --type custom</code> is intentionally unsupported.
              </p>
            </article>
          </div>

          <h3>2. Provide authentication</h3>
          <p>
            Export credentials or put them in the current directory's <code>.env</code>; exported values win. Set
            <code>METABENCH_ENV_FILE</code> to load another file. For CLIs with portable file auth, Metabench copies only
            the standard credential file into a disposable per-repeat home when explicit auth is absent. Codex, Grok,
            and Muse Code reverse this: they prefer <code>~/.codex/auth.json</code>, <code>~/.grok/auth.json</code>, or{" "}
            <code>~/.config/muse/auth.json</code> and use the key only when that file is missing. Kimi Code, Cursor, and the shipped DeepSeek bundle are env-only. Do not commit credential files.
          </p>
          <CodeBlock>{`# .env — keep this out of version control
# Codex: used only without ~/.codex/auth.json; choose one
OPENAI_API_KEY=...
# CODEX_ACCESS_TOKEN=...

# Grok: used only without ~/.grok/auth.json
# XAI_API_KEY=...

# Muse Code: used only without ~/.config/muse/auth.json
# META_API_KEY=...

# Antigravity: the antigravity-oauth-token JSON, else that file is copied
# METABENCH_ANTIGRAVITY_OAUTH_TOKEN='{"token":{...}}'

# Cursor: a Cursor dashboard API key
# CURSOR_API_KEY=...

# DeepSeek Harness: DeepSeek Flash V4.1 through OpenRouter
# OPENROUTER_API_KEY=...

# Claude Code: choose one
ANTHROPIC_API_KEY=...
# CLAUDE_CODE_OAUTH_TOKEN=...

# Kimi Code: the built-in profile supplies the K3 model/base/provider
KIMI_MODEL_API_KEY=...
# KIMI_MODEL_BASE_URL=https://your-endpoint.example/v1
# KIMI_MODEL_NAME=kimi-k3

# opencode: the built-in profile routes through OpenRouter
# OPENROUTER_API_KEY=...`}</CodeBlock>
          <p>
            Claude Code also accepts <code>ANTHROPIC_AUTH_TOKEN</code>. A Bedrock or Vertex flag counts as its auth only
            when a named profile declares the flag in <code>authEnv</code> together with the cloud credential variables
            (or bakes them into the image); an undeclared host flag is ignored and never reaches the container. opencode receives only its recognized provider-key variables; provider config does not forward
            arbitrary credential variables. A custom harness can name an <code>envFile</code> and/or list overrides in
            <code>authEnv</code>. Under <code>network.mode: "model-apis"</code>, it must also declare provider hosts in
            <code>allowHosts</code>. Keep secret values out of <code>harness.json</code>.
          </p>
          <p>
            The Kimi adapter does not forward subscription or OAuth credentials and rejects <code>api.kimi.com</code>.
            Kimi's{" "}
            <a href="https://www.kimi.com/code/docs/en/kimi-code/community-guidelines.html">
              subscription guidelines
            </a>{" "}
            prohibit non-interactive automation and scripted batch execution, so benchmark runs require an
            automation-permitted API or local deployment.
          </p>
          <p>
            Use dedicated, revocable, least-privilege credentials. Metabench redacts exact matches for known secret
            values before persisting outputs, including content, entry names, symlink targets, and returned report
            values. Raw-scrubbed credential values must be at least 12 UTF-8 bytes and not numeric or trivially common;
            unsafe-short values are rejected before launch. Transformed, encoded, or reconstructed values may remain. Stronger secrecy requires
            an external credential broker that keeps reusable secrets outside the agent and grants scoped,
            short-lived access.
          </p>

          <h3>3. Add a built-in CLI profile</h3>
          <CodeBlock>{`metabench harness create my-codex \\
  --type codex \\
  --model gpt-6-astra \\
  --config '{"model_reasoning_effort":"high"}'

metabench harness --show my-codex
metabench harness validate my-codex
metabench run --harness my-codex --benchmark examples/sha256-node`}</CodeBlock>
          <p>
            This writes <code>.metabench/harnesses/my-codex/harness.json</code>. Use <code>METABENCH_HOME</code> or the
            global <code>--root-dir</code> option to change the profile root. Commit the same bundle under
            <code>harnesses/my-codex/</code> only when it should ship with Metabench. The profile validator checks its
            structure; the first benchmark run verifies the CLI, authentication, skills, and runtime.
          </p>
          <p>
            A standard host <code>auth.json</code> is copied directly when present, and environment tokens are then not
            forwarded. Without one, Metabench invokes <code>codex login</code> with the environment token inside the
            composed harness image against a Metabench-owned seed. Alternatively, use{" "}
            <code>METABENCH_CODEX_HOME</code> as a credential source when it contains <code>auth.json</code>.
          </p>
          <p>
            Repeat <code>--skill</code>, <code>--plugin</code>, <code>--marketplace</code>, or <code>--extra-arg</code> as
            needed. <code>--config</code> configures Codex or opencode; <code>--agent</code> is opencode-only. Use
            <code>metabench run --model</code> for a one-off model override instead of creating another profile. Kimi
            profiles reject <code>--skill</code>, <code>--plugin</code>, <code>--marketplace</code>,
            <code>--config</code>, and <code>--agent</code>.
          </p>

          <h3>4. Or add a different agent CLI</h3>
          <p>
            Start with <code>metabench harness install-skill</code> when you want an agent to author the bundle, or create
            these two files yourself:
          </p>
          <CodeBlock>{`.metabench/harnesses/my-cli/
├── harness.json
└── Dockerfile`}</CodeBlock>

          <h4>harness.json</h4>
          <CodeBlock>{`{
  "name": "my-cli",
  "type": "custom",
  "model": "provider/model",
  "version": "1.2.3",
  "command": ["my-cli", "--print", "{{PROMPT}}"],
  "envFile": "~/.config/my-cli/metabench.env",
  "authEnv": ["MY_CLI_API_KEY"],
  "allowHosts": ["api.example.com"]
}`}</CodeBlock>

          <h4>Dockerfile</h4>
          <CodeBlock>{`ARG BASE_IMAGE
FROM \${BASE_IMAGE}
# Install a pinned version of my-cli here.`}</CodeBlock>
          <p>
            Replace the placeholder command, host, and install step with the real CLI. The directory and manifest names
            must match. The Dockerfile must declare <code>ARG BASE_IMAGE</code>, and its final <code>FROM</code> instruction
            must use <code>{"${BASE_IMAGE}"}</code> so the CLI layers onto each benchmark image. The prompt goes to stdin
            unless a command token contains <code>{"{{PROMPT}}"}</code>. The CLI must print the completion JSON block
            that Metabench appends to the task prompt.
          </p>
          <p>
            The manifest's <code>model</code> value labels the report; it does not configure the custom CLI. Select the
            actual model in the CLI command or its installed configuration, and keep the label aligned with that choice.
          </p>

          <h3>5. Validate the custom bundle, then run it</h3>
          <CodeBlock>{`export MY_CLI_API_KEY=...
metabench harness validate my-cli
metabench run --harness my-cli --benchmark examples/sha256-node`}</CodeBlock>
          <p>
            Named custom validation checks the manifest, Dockerfile, and optional <code>envFile</code>, builds against a
            generic Debian image, and runs one hello prompt. It proves that the CLI launches and exits zero; the
            benchmark run proves prompt handling, output files, authentication, and the completion contract.
          </p>
          <p>
            Review the <a href={`${hrefTo("harness-json")}#built-in-harnesses`}>built-in harness behavior</a>,
            {" "}<a href={`${hrefTo("harness-json")}#authentication`}>authentication rules</a>, and the full
            {" "}<a href={hrefTo("harness-json")}>harness.json field reference</a> when you need another option.
          </p>
        </section>
      )}
    </DocsShell>
  );
}

function referenceLabel(): string {
  return REFERENCE_TOPICS.find((t) => t.slug === page)?.label ?? "Reference";
}

function ReferenceIndexPage() {
  return (
    <DocsShell>
      <PageIntro
        kicker="reference"
        title="Reference"
        text="Command and file contracts. Pick a topic."
      />
      <section className="doc-section">
        <ul className="doc-list">
          {REFERENCE_TOPICS.map((t) => (
            <li key={t.slug}>
              <a href={hrefTo(t.slug)}>{t.label}</a>
              <span>{t.description}</span>
            </li>
          ))}
        </ul>
      </section>
    </DocsShell>
  );
}

function CommandsPage() {
  return (
    <DocsShell>
      <PageIntro kicker="docs" title="Commands" />

      <section id="commands" className="doc-section">
        <h2>Commands</h2>
        <p>
          <code>metabench</code> groups commands as <code>run</code>, <code>grade</code>, <code>report</code>,{" "}
          <code>benchmark</code>, <code>harness</code>, and <code>cloud</code>. The global options apply to every
          command; add <code>--help</code> to any command for its own usage.
        </p>

        <h3>Common invocations</h3>
        <div className="doc-table">
          <div>
            <b>Benchmarks</b>
            <span className="doc-command-stack">
              <code>metabench benchmark list</code>
              <code>metabench benchmark validate suite/task --deep</code>
            </span>
          </div>
          <div>
            <b>Run one case</b>
            <code>metabench run --harness codex --benchmark suite/task</code>
          </div>
          <div>
            <b>Preview a matrix</b>
            <code>metabench run --all --dry-run</code>
          </div>
          <div>
            <b>Preview a cloud fleet</b>
            <code>metabench cloud run --dry-run --benchmark suite/task --harness codex</code>
          </div>
          <div>
            <b>Reports</b>
            <span className="doc-command-stack">
              <code>metabench report merge results --out results/report</code>
              <code>metabench report consumption results/report --window week</code>
              <code>metabench report view results/report</code>
            </span>
          </div>
        </div>
        <p>
          Without <code>--dry-run</code>, <code>--all</code> runs every harness against every benchmark and spends
          real API credits on each combination. Preview the expansion first, then narrow it with{" "}
          <code>--harness</code> or <code>--benchmark</code>.
        </p>

        <h3>Global options</h3>
        <FieldTable
          rows={[
            { field: "--json", need: "optional", defaultValue: "off", children: <>Emit command-specific parseable JSON to stdout and disable human formatting.</> },
            { field: "--root-dir <path>", need: "optional", defaultValue: "—", children: <>Metabench home directory used for harness + benchmark discovery. Overrides <code>./.metabench</code> and <code>~/.metabench</code>.</> },
            { field: "--version", need: "optional", defaultValue: "—", children: <>Print the installed Metabench version.</> },
            { field: "--help", need: "optional", defaultValue: "—", children: <>Print usage for the program or any subcommand.</> },
          ]}
        />

        <h3>metabench run</h3>
        <CommandCards
          cards={[
            {
              usage: "metabench run --harness codex --benchmark examples/sha256-node",
              children: <>Run one or more harnesses against one or more benchmarks.</>,
              rows: [
                { field: "--harness <name>", need: "optional", defaultValue: "—", children: <>Harness adapter name. Repeatable; <code>--all</code> defaults to every adapter.</> },
                { field: "--benchmark <slug>", need: "optional", defaultValue: "—", children: <>Benchmark slug as <code>suite/task</code>. Repeatable; <code>--all</code> defaults to every benchmark.</> },
                { field: "--all", need: "optional", defaultValue: "off", children: <>Run every selected harness against every selected benchmark. With no <code>--harness</code> or <code>--benchmark</code>, that is every adapter against every benchmark on paid APIs; preview it with <code>--dry-run</code>.</> },
                { field: "--repeats <n>", need: "optional", defaultValue: "1", children: <>Repeats per harness × benchmark cell, up to 100. Agents are stochastic and most judges are pass/fail, so a single repeat cannot separate two harnesses.</> },
                { field: "--verify-judge", need: "optional", defaultValue: "off", children: <>Grade every repeat twice and fail if the two verdicts differ. Doubles grading cost; use it when authoring or changing a judge.</> },
                { field: "--model <model>", need: "optional", defaultValue: "—", children: <>Model alias to pass to the adapter. Valid only when one harness is selected.</> },
                { field: "--dry-run", need: "optional", defaultValue: "off", children: <>Print the harness × benchmark expansion, write <code>plan.json</code>, and exit without building containers or spending API credits.</> },
                { field: "--history <path>", need: "optional", defaultValue: "<results-dir>", children: <>Prior results or <code>report.json</code> used to estimate planned per-repeat rates. Repeatable.</> },
                { field: "--plan-start <iso>", need: "optional", defaultValue: "now", children: <>UTC instant to place the serial capacity plan.</> },
                { field: "--plan-out <dir>", need: "optional", defaultValue: "--report-out", children: <>Directory for <code>plan.json</code>.</> },
                { field: "--report-out <path>", need: "optional", defaultValue: "<results-dir>/report", children: <>Matrix report output directory.</> },
                { field: "--results-dir <path>", need: "optional", defaultValue: "results", children: <>Results output directory.</> },
                { field: "--cleanup <mode>", need: "optional", defaultValue: "container", children: <>Docker cleanup after the run. <code>container</code> removes per-run containers and scratch images but keeps the cached benchmark/agent images; <code>full</code> also removes those images once the whole run finishes; <code>none</code> keeps per-run containers and images for debugging.</> },
                { field: "--skip-judge", need: "optional", defaultValue: "off", children: <>Save the harness output and do not grade. Grade later with <code>metabench grade</code>. Cannot be combined with <code>--verify-judge</code>.</> },
              ],
            },
          ]}
        />

        <h3>metabench grade</h3>
        <CommandCards
          cards={[
            {
              usage: "metabench grade [results-dir]",
              children: <>Grade repeats saved by <code>run --skip-judge</code> or <code>cloud run --judge local</code>. Declared harness files are in <code>&lt;repeat&gt;/output/</code>. The judge workspace is copied to <code>&lt;repeat&gt;/judge/</code>.</>,
              rows: [
                { field: "[results-dir]", need: "optional", defaultValue: "results", children: <>Directory to scan for repeats that have <code>run.json</code> and no <code>judge.json</code>.</> },
              ],
            },
          ]}
        />

        <h3>metabench cloud</h3>
        <p>
          <code>cloud run</code> creates one DigitalOcean Droplet per benchmark, copies this checkout onto it, and
          runs Metabench there. <code>clouds/digitalocean.json</code> ships the region, image, project, and sizes.
          Account settings (<code>context</code>, <code>sshKey</code>, <code>identityFile</code>) belong in{" "}
          <code>.metabench/clouds/digitalocean.json</code> or <code>~/.metabench/clouds/digitalocean.json</code>.
          The project file wins. <code>DIGITALOCEAN_CONTEXT</code>, <code>METABENCH_CLOUD_SSH_KEY</code>, and{" "}
          <code>METABENCH_SSH_IDENTITY</code> override the files. <code>--dry-run</code> does not need them and does
          not call <code>doctl</code>.
        </p>
        <p>
          Machines are removed once every possibly started worker has finished and its results have been fetched.
          Failed collection or an uncertain worker status preserves the fleet for recovery with <code>cloud fetch</code>.
          During <code>cloud run</code>, <code>SIGINT</code> cancels the run and deletes the fleet;{" "}
          <code>SIGTERM</code> detaches and leaves workers running. Workers also continue if the coordinator exits
          unexpectedly. Use <code>cloud list</code> to find the run and <code>cloud fetch</code> to recover it,
          or <code>cloud destroy</code> to remove its remaining resources.
        </p>
        <CommandCards
          cards={[
            {
              usage: "metabench cloud run --benchmark examples/sha256-node --harness codex",
              children: <>Fan a matrix across one VM per benchmark, fetch the results, then remove the machines once collection is complete.</>,
              rows: [
                { field: "--provider <name>", need: "optional", defaultValue: "digitalocean", children: <>Cloud provider. DigitalOcean is the built-in provider.</> },
                { field: "--harness <name>", need: "optional", defaultValue: "every harness with --all", children: <>Harness adapter name. Repeatable.</> },
                { field: "--benchmark <slug>", need: "optional", defaultValue: "every benchmark with --all", children: <>Benchmark slug as <code>suite/task</code>. Repeatable. One machine runs every selected harness for that benchmark.</> },
                { field: "--all", need: "optional", defaultValue: "off", children: <>Run every selected harness against every selected benchmark.</> },
                { field: "--repeats <n>", need: "optional", defaultValue: "1", children: <>Repeats per harness on each machine, from 1 to 100.</> },
                { field: "--model <model>", need: "optional", defaultValue: "—", children: <>Model alias. Valid only when one harness is selected.</> },
                { field: "--judge <cloud|local>", need: "optional", defaultValue: "cloud", children: <><code>cloud</code> grades on the VM. <code>local</code> runs <code>--skip-judge</code> there and grades the fetched repeats in Docker on this machine. Machine size stays on <code>resources.class</code>.</> },
                { field: "--dry-run", need: "optional", defaultValue: "off", children: <>Print the machine plan and exit without calling <code>doctl</code>.</> },
                { field: "--results-dir <path>", need: "optional", defaultValue: "results/cloud/<run-id>", children: <>Local directory for fetched shard results and <code>fleet.json</code>.</> },
                { field: "--env-file <path>", need: "optional", defaultValue: "METABENCH_ENV_FILE or ./.env", children: <>Env file copied to each VM over SSH, mode 0600, after the firewall allows this machine. Relative paths use the caller's current directory; <code>--repo</code> and <code>--bench-repo</code> do not change local env file selection.</> },
                { field: "--repo <path>", need: "optional", defaultValue: "current directory", children: <>Metabench checkout to copy onto each VM.</> },
                { field: "--bench-repo <path>", need: "optional", defaultValue: "—", children: <>Second checkout synced to <code>/var/metabench/bench</code>. The run starts there and discovers its <code>benchmarks/</code> and <code>.metabench/harnesses/</code>; the Metabench checkout supplies the toolchain.</> },
                { field: "--bench-setup <cmd>", need: "optional", defaultValue: "—", children: <>Shell command run on each VM after building Metabench and before the benchmark run, for example to build a base image. Requires <code>--bench-repo</code>.</> },
                { field: "--bench-exclude <pattern>", need: "optional", defaultValue: "—", children: <>Extra root-anchored rsync exclude for the benchmark checkout. Repeatable.</> },
              ],
            },
            {
              usage: "metabench cloud list [run-id]",
              children: <>List Metabench machines grouped by run. Supply a run id to also probe each machine's worker state over SSH.</>,
              rows: [
                { field: "[run-id]", need: "optional", defaultValue: "all runs", children: <>Run id printed by <code>cloud run</code>, shaped <code>mb…</code>.</> },
                { field: "--provider <name>", need: "optional", defaultValue: "digitalocean", children: <>Cloud provider.</> },
              ],
            },
            {
              usage: "metabench cloud fetch <run-id> --wait 30 --destroy",
              children: <>Reattach to a run and download finished shards. Fetching again is safe. By default, fetch adds this machine's current public IPv4 /32 to the run's SSH firewall, retaining existing rules; connection failures also refresh access before retrying.</>,
              rows: [
                { field: "<run-id>", need: "required", defaultValue: "—", children: <>Run id printed by <code>cloud run</code> or shown by <code>cloud list</code>.</> },
                { field: "--provider <name>", need: "optional", defaultValue: "digitalocean", children: <>Cloud provider.</> },
                { field: "--results-dir <path>", need: "optional", defaultValue: "results/cloud/<run-id>", children: <>Local directory for fetched shard results. Use the original results directory to retain benchmark display names from <code>fleet.json</code>.</> },
                { field: "--wait <minutes>", need: "optional", defaultValue: "0", children: <>Poll still-running workers for up to this many minutes before fetching, from 0 to 720. With 0, fetch only workers that have already finished.</> },
                { field: "--judge <cloud|local>", need: "optional", defaultValue: "cloud", children: <><code>cloud</code> fetches results without local grading. <code>local</code> grades fetched pending repeats in Docker on this machine.</> },
                { field: "--destroy", need: "optional", defaultValue: "off", children: <>Delete the run's machines, firewall, and tag once every possibly started worker has finished and its results have been fetched. Running or unknown workers and failed downloads preserve the fleet.</> },
                { field: "--allow-my-ip / --no-allow-my-ip", need: "optional", defaultValue: "allow", children: <>Automatically update SSH access for this machine's public IPv4. Use <code>--no-allow-my-ip</code> to leave the firewall unchanged.</> },
              ],
            },
            {
              usage: "metabench cloud destroy <run-id>",
              children: <>Delete any Droplets, firewall, and run tag still left for a cloud run.</>,
              rows: [
                { field: "<run-id>", need: "required", defaultValue: "—", children: <>Run id printed by <code>cloud run</code>, shaped <code>mb…</code>.</> },
                { field: "--provider <name>", need: "optional", defaultValue: "digitalocean", children: <>Cloud provider.</> },
              ],
            },
          ]}
        />

        <h3>metabench report</h3>
        <CommandCards
          cards={[
            {
              usage: "metabench report merge <paths...> --out results/report",
              children: <>Merge saved benchmark results into the <code>report.json</code> consumed by the viewer.</>,
              rows: [
                { field: "<paths...>", need: "required", defaultValue: "—", children: <>Paths to scan for sibling <code>run.json</code> / <code>judge.json</code> pairs, or direct <code>report.json</code> files.</> },
                { field: "--out <dir>", need: "optional", defaultValue: ".", children: <>Output directory for <code>report.json</code>.</> },
              ],
            },
            {
              usage: "metabench report consumption <paths...> --window week",
              children: <>Derive planned vs actual token and cost consumption by UTC week or hour, including usage percentages when a plan is available. A live run snapshots the completing harness immediately after it finishes and before the judge starts. Weekly usage is that harness's after − before delta.</>,
              rows: [
                { field: "<paths...>", need: "required", defaultValue: "—", children: <>Paths to scan for results, <code>report.json</code>, or <code>plan.json</code>.</> },
                { field: "--window <week|hour>", need: "optional", defaultValue: "week", children: <>Bucket size. Weekly buckets use the ISO week; hourly buckets use the UTC hour of each repeat's timestamp.</> },
                { field: "--plan <file>", need: "optional", defaultValue: "newest plan.json", children: <>Explicit <code>plan.json</code> to compare against.</> },
                { field: "--week <iso-week>", need: "optional", defaultValue: "current UTC week", children: <>ISO week to open/close snapshots for. Week window only.</> },
                { field: "--period <key>", need: "optional", defaultValue: "current period", children: <>Period key to open/close. ISO week or UTC hour; overrides <code>--week</code>.</> },
                { field: "--snapshot-dir <dir>", need: "optional", defaultValue: "<first-path>/snapshots", children: <>Directory for per-harness <code>before.json</code> / <code>after.json</code>. Each supported harness is snapshotted automatically. Week-open before is never overwritten.</> },
              ],
            },
            {
              usage: "metabench report view <dir>",
              children: <>Serve an interactive viewer for saved results or <code>report.json</code> files.</>,
              rows: [
                { field: "<dir>", need: "required", defaultValue: "—", children: <>Directory to scan. If it contains <code>report.json</code> files, those are loaded; otherwise Metabench scans for saved result files.</> },
              ],
            },
          ]}
        />

        <h3>metabench benchmark</h3>
        <CommandCards
          cards={[
            {
              usage: "metabench benchmark list",
              children: <>List available benchmarks.</>,
            },
            {
              usage: "metabench benchmark validate [slug]",
              children: <>Sanity-check a benchmark manifest, workspace, judge, and scripts.</>,
              rows: [
                { field: "[slug]", need: "optional", defaultValue: "all", children: <>Benchmark <code>suite/task</code>. Omit to validate every benchmark.</> },
                { field: "--deep", need: "optional", defaultValue: "off", children: <>Run task-quality audit checks in addition to basic validation.</> },
                { field: "--audit-out <path>", need: "optional", defaultValue: "—", children: <>Write a structured deep audit JSON report.</> },
                { field: "--build", need: "optional", defaultValue: "off", children: <>Also build the benchmark Docker image. Requires Docker.</> },
              ],
            },
            {
              usage: "metabench benchmark view",
              children: <>Open an interactive browser for available benchmarks.</>,
              rows: [
                { field: "--no-open", need: "optional", defaultValue: "off", children: <>Serve the viewer without opening the default browser.</> },
              ],
            },
            {
              usage: "metabench benchmark install-skill",
              children: <>Install the bundled <code>create-benchmark</code> authoring skill into a Claude Code skills directory.</>,
              rows: [
                { field: "--project", need: "optional", defaultValue: "off", children: <>Install into <code>&lt;cwd&gt;/.claude/skills</code> instead of <code>~/.claude/skills</code>.</> },
                { field: "--dest <dir>", need: "optional", defaultValue: "~/.claude/skills", children: <>Install into an explicit skills directory.</> },
              ],
            },
          ]}
        />

        <h3>metabench harness</h3>
        <p>
          Manage harness profiles in <code>./harnesses</code>, <code>./.metabench/harnesses</code>, and{" "}
          <code>~/.metabench/harnesses</code>. Custom harnesses are hand-authored bundles, not
          scaffolded by <code>create</code>.
        </p>
        <CommandCards
          cards={[
            {
              usage: "metabench harness --show <name>",
              children: <>Print a user or built-in harness manifest.</>,
            },
            {
              usage: "metabench harness create <name>",
              children: <>Create a harness profile. Custom harnesses are hand-authored bundles, not scaffolded here.</>,
              rows: [
                { field: "<name>", need: "required", defaultValue: "none", children: <>Harness profile name.</> },
                { field: "--type <type>", need: "required", defaultValue: "none", children: <>Base harness type: <code>antigravity</code>, <code>claude-code</code>, <code>codex</code>, <code>grok</code>, <code>kimicode</code>, <code>musecode</code>, or <code>opencode</code>.</> },
                { field: "--model <model>", need: "optional", defaultValue: "—", children: <>Default model for the profile.</> },
                { field: "--skill <path>", need: "optional", defaultValue: "—", children: <>Add a <code>SKILL.md</code> directory to the profile. Repeatable.</> },
                { field: "--plugin <selector>", need: "optional", defaultValue: "—", children: <>Add a plugin selector/module to the profile. Repeatable.</> },
                { field: "--marketplace <source>", need: "optional", defaultValue: "—", children: <>Add a plugin marketplace source. Repeatable.</> },
                { field: "--config <json-or-path>", need: "optional", defaultValue: "—", children: <>Adapter config JSON object or path.</> },
                { field: "--agent <name>", need: "optional", defaultValue: "—", children: <>Default opencode agent.</> },
                { field: "--extra-arg <arg>", need: "optional", defaultValue: "—", children: <>Extra CLI arg to pass to the harness. Repeatable.</> },
                { field: "--force", need: "optional", defaultValue: "off", children: <>Replace an existing profile with the same name.</> },
                { field: "--overwrite", need: "optional", defaultValue: "off", children: <>Alias for <code>--force</code>.</> },
              ],
            },
            {
              usage: "metabench harness list",
              children: <>List harness profiles.</>,
            },
            {
              usage: "metabench harness remove <name>",
              children: <>Remove a project or user harness profile. Alias: <code>rm</code>.</>,
            },
            {
              usage: "metabench harness validate [name]",
              children: <>Validate harness profiles. A named custom harness is also built and hello-checked.</>,
            },
            {
              usage: "metabench harness install-skill",
              children: <>Install the bundled <code>create-custom-harness</code> and <code>create-harness-config</code> authoring skills into a Claude Code skills directory.</>,
              rows: [
                { field: "--project", need: "optional", defaultValue: "off", children: <>Install into <code>&lt;cwd&gt;/.claude/skills</code> instead of <code>~/.claude/skills</code>.</> },
                { field: "--dest <dir>", need: "optional", defaultValue: "~/.claude/skills", children: <>Install into an explicit skills directory.</> },
              ],
            },
          ]}
        />
      </section>
    </DocsShell>
  );
}

function ReferencePage() {
  return (
    <DocsShell>
      <PageIntro kicker="reference" title={referenceLabel()} />

      {page === "benchmark-json" && (
      <section id="benchmark-json" className="doc-section">
        <h2>benchmark.json</h2>
        <p>
          A benchmark manifest defines one task. It names the prompt, starting workspace, expected outputs,
          judge command, Docker image, and agent network policy.
        </p>
        <CodeBlock>{`{
  "suite": "examples",
  "id": "sha256-node",
  "title": "Iterated SHA-256 - Node.js",
  "language": "javascript",
  "output": { "files": ["build.sh"] }
}`}</CodeBlock>
        <FieldTable
          rows={[
            {
              field: "suite",
              need: "optional",
              defaultValue: "parent directory name",
              children: <>Suite name in the benchmark slug. <code>examples/sha256-node</code> has suite <code>examples</code>. Defaults to the parent directory name (the <code>{"<suite>/<task>/"}</code> layout) when omitted.</>,
            },
            {
              field: "id",
              need: "required",
              defaultValue: "none",
              children: <>Task name in the benchmark slug. Must be non-empty.</>,
            },
            {
              field: "title",
              need: "required",
              defaultValue: "none",
              children: <>Human-readable benchmark title used in reports and docs.</>,
            },
            {
              field: "description",
              need: "optional",
              defaultValue: "omitted",
              children: <>Short task summary for lists, reports, and benchmark cards.</>,
            },
            {
              field: "language",
              need: "optional",
              defaultValue: "omitted",
              children: <>Label for validation and reporting.</>,
            },
            {
              field: "prompt",
              need: "optional",
              defaultValue: "prompt.md",
              children: <>Prompt file relative to the benchmark directory.</>,
            },
            {
              field: "prompt_source",
              need: "optional",
              defaultValue: "omitted",
              children: <>Renders the prompt from a GitHub issue instead of a prompt file. Cannot be combined with <code>prompt</code>.</>,
              fields: [
                { field: "type", need: "required", defaultValue: "none", children: <>Must be <code>github_issue</code>.</> },
                { field: "url", need: "required", defaultValue: "none", children: <>GitHub issue URL. Pull requests are rejected.</> },
                { field: "snapshot_file", need: "optional", defaultValue: "omitted", children: <>Benchmark-relative JSON snapshot of the issue. Pin one for reproducible runs; without it the issue is fetched at run time.</> },
              ],
            },
            {
              field: "workspace",
              need: "optional",
              defaultValue: "{ type: \"filesystem\", path: \"workspace\" }",
              children: <>Starting workspace object. Omit <code>type</code> for filesystem; set <code>type</code> to <code>git</code> and provide <code>source</code> for a repo checkout.</>,
              fields: [
                { field: "type", need: "optional", defaultValue: "filesystem", children: <><code>filesystem</code> reads a local directory; <code>git</code> clones a repository.</> },
                { field: "path", need: "optional", defaultValue: "workspace", children: <>Filesystem workspace directory relative to <code>benchmark.json</code>.</> },
                { field: "source", need: "required for git", defaultValue: "none", children: <>Git URL, scp-like ref, absolute path, or benchmark-relative local path.</> },
                { field: "ref", need: "optional", defaultValue: "source default HEAD", children: <>Branch, tag, or commit. Pin this for reproducible benchmarks.</> },
                { field: "history", need: "optional", defaultValue: "strip", children: <><code>strip</code> removes <code>.git</code>; <code>squash</code> keeps a fresh one-commit repo; <code>keep</code> preserves full history and weakens anti-cheat.</> },
              ],
            },
            {
              field: "output",
              need: "required",
              defaultValue: "none",
              children: <>Declares what crosses from the agent run into grading. Use <code>files</code> for the strongest boundary; use <code>includeWorkspace</code> only for multi-file outputs.</>,
              fields: [
                { field: "files", need: "optional", defaultValue: "[]", children: <>Relative file paths copied into Room B. Required unless <code>includeWorkspace</code> is true.</> },
                { field: "includeWorkspace", need: "optional", defaultValue: "false", children: <>Copies the full post-run workspace into grading. Useful for broad changes; weaker than listing exact output files.</> },
              ],
            },
            {
              field: "agent",
              need: "optional",
              defaultValue: "omitted",
              children: <>Agent-phase limits.</>,
              fields: [
                { field: "timeout", need: "optional", defaultValue: "1800", children: <>Agent deadline in seconds. Must be positive and at most 2,147,483.</> },
              ],
            },
            {
              field: "judge",
              need: "optional",
              defaultValue: "{ command: \"judge/run.sh\", sandbox: true }",
              children: <>Single grading step. The default runs <code>judge/run.sh</code>; a custom <code>judge.command</code> is a wrapper and must invoke <code>judge/run.sh</code>.</>,
              fields: [
                { field: "command", need: "optional", defaultValue: "judge/run.sh", children: <>Command run from the benchmark directory in Room B. <code>{"{{workspace}}"}</code> expands to <code>/workspace</code>.</> },
                { field: "sandbox", need: "optional", defaultValue: "true", children: <>Adds <code>--network=none</code> to the judge container. Set false only if grading needs network.</> },
                { field: "timeout", need: "optional", defaultValue: "1800", children: <>Grading-stage timeout in seconds. Must be positive and at most 2,147,483.</> },
              ],
            },
            {
              field: "docker",
              need: "optional",
              defaultValue: "omitted",
              children: <>Docker build and run overrides. When omitted, the benchmark's <code>Dockerfile</code> is used as-is.</>,
              fields: [
                { field: "dockerfile", need: "optional", defaultValue: "Dockerfile", children: <>Benchmark Dockerfile path relative to the benchmark directory.</> },
                { field: "image", need: "optional", defaultValue: "derived tag", children: <>Explicit image tag; it must start with <code>metabench-</code> so a run never overwrites or deletes an unrelated local image. If omitted, Metabench derives one from the benchmark slug.</> },
                { field: "build_args", need: "optional", defaultValue: "omitted", children: <>String build args passed to <code>docker build</code>.</> },
                { field: "prepare", need: "optional", defaultValue: "omitted", children: <>Single-line dependency warmup command run in a cached image layer. Metabench mounts the filesystem workspace read-only at <code>/workspace</code> and runs the command there. It must be idempotent: when the agent runs as a non-root uid, it runs a second time with <code>HOME=/tmp</code> so the agent shares the warmed caches.</> },
                { field: "run_args", need: "optional", defaultValue: "[]", children: <>Extra <code>docker run</code> flags, such as CPU or memory limits.</> },
                { field: "mounts", need: "optional", defaultValue: "[]", children: <>Extra mounts with <code>host</code>, <code>container</code>, and optional <code>readonly</code>.</> },
                { field: "target", need: "optional", defaultValue: "omitted", children: <>Multi-stage Dockerfile target to build for both agent and judge roles.</> },
              ],
            },
            {
              field: "network",
              need: "optional",
              defaultValue: "{ mode: \"model-apis\" }",
              children: <>Agent-phase network policy.</>,
              fields: [
                { field: "mode", need: "optional", defaultValue: "model-apis", children: <><code>model-apis</code> allows model/auth hosts plus <code>allow</code>, <code>open</code> explicitly permits unrestricted egress, and <code>none</code> allows no egress except explicit <code>allow</code>.</> },
                { field: "allow / deny", need: "optional", defaultValue: "[] / []", children: <>Exact hosts or wildcard hosts. <code>deny</code> removes hosts after defaults and <code>allow</code> are combined.</> },
              ],
            },
          ]}
        />
      </section>
      )}

      {page === "harness-json" && (
      <section id="harness-json" className="doc-section">
        <h2>harness.json</h2>
        <p>
          A harness profile defines one agent CLI configuration. Profiles live in <code>harnesses/</code>,
          <code>.metabench/harnesses/</code>, or <code>~/.metabench/harnesses/</code>.
        </p>
        <CodeBlock>{`{
  "name": "codex",
  "type": "codex",
  "model": "gpt-6-astra",
  "allowHosts": ["api.openai.com", "chatgpt.com", "auth.openai.com"],
  "version": "0.160.1"
}`}</CodeBlock>
        <FieldTable
          rows={[
            {
              field: "name",
              need: "required",
              defaultValue: "none",
              children: <>Profile name and run identifier. It must match the profile directory name.</>,
            },
            {
              field: "type",
              need: "required",
              defaultValue: "none",
              children: <><code>antigravity</code>, <code>claude-code</code>, <code>codex</code>, <code>grok</code>, <code>kimicode</code>, <code>musecode</code>, <code>opencode</code>, or <code>custom</code>.</>,
            },
            {
              field: "model",
              need: "optional",
              defaultValue: "adapter default",
              children: <>Default model passed to the adapter. For built-in CLI types, <code>metabench run --model</code> wins, then the CLI's <code>METABENCH_*_MODEL</code> variable (for example <code>METABENCH_CODEX_MODEL</code> or <code>METABENCH_CLAUDE_MODEL</code>), then this field.</>,
            },
            {
              field: "baseUrl",
              need: "kimicode only",
              defaultValue: "provider default",
              children: <>HTTP(S) model API base URL. <code>KIMI_MODEL_BASE_URL</code> overrides it; keep credentials out of this field.</>,
            },
            {
              field: "providerType",
              need: "kimicode only",
              defaultValue: "kimi",
              children: <><code>kimi</code>, <code>openai</code>, or <code>anthropic</code>. <code>KIMI_MODEL_PROVIDER_TYPE</code> overrides it.</>,
            },
            {
              field: "allowHosts",
              need: "optional",
              defaultValue: "CLI family defaults",
              children: <>Model/auth hosts allowed when a benchmark uses <code>network.mode: "model-apis"</code>. Custom harnesses have no defaults.</>,
            },
            {
              field: "version",
              need: "optional",
              defaultValue: "built-in pin; custom for custom harnesses",
              children: <>For built-in CLI types, the version installed into the composed image and recorded in provenance; a built-in version env override can still win. For custom harnesses, this is a provenance label only.</>,
            },
            {
              field: "command",
              need: "required for custom",
              defaultValue: "none",
              children: <>Non-empty argv run in the agent container. The prompt is piped to stdin unless an argv token contains <code>{"{{PROMPT}}"}</code>.</>,
            },
            {
              field: "dockerfile",
              need: "custom only",
              defaultValue: "Dockerfile",
              children: <>Bundle-relative Dockerfile. It must declare <code>ARG BASE_IMAGE</code> and finish from <code>{"${BASE_IMAGE}"}</code>.</>,
            },
            {
              field: "authEnv",
              need: "optional",
              defaultValue: "[]",
              children: <>Extra environment-variable names forwarded as secrets. For custom harnesses, their shell/caller-dotenv values override matching <code>envFile</code> entries.</>,
            },
            {
              field: "envFile",
              need: "custom only",
              defaultValue: "none",
              children: <>Dotenv file forwarded in full. Relative paths resolve from the bundle; <code>~</code> and absolute paths are supported.</>,
            },
          ]}
        />

        <h3>Harness settings</h3>
        <p>These are independent root fields. The profile's <code>type</code> determines how they are applied.</p>
        <FieldTable
          rows={[
            {
              field: "skills",
              need: "optional",
              defaultValue: "[]",
              children: <>Skill directories containing <code>SKILL.md</code>. <code>name</code> defaults to the source basename.</>,
            },
            {
              field: "marketplaces",
              need: "optional",
              defaultValue: "[]",
              children: <>Claude Code and Codex marketplace URLs, local paths, or GitHub selectors.</>,
            },
            {
              field: "mcpServers",
              need: "optional",
              defaultValue: "[]",
              children: <>Named Claude Code or Codex stdio or remote MCP server definitions. A stdio <code>env</code> object maps MCP variable names to host environment-variable names; literal secret values are rejected and referenced values are forwarded automatically.</>,
            },
            {
              field: "config",
              need: "optional",
              defaultValue: "{}",
              children: <>Non-secret Codex TOML overrides or an opencode config object. Secret-looking literal Codex keys are rejected; use referenced environment variables for credentials.</>,
            },
            {
              field: "agent",
              need: "optional",
              defaultValue: "omitted",
              children: <>Default opencode agent passed as <code>--agent</code>.</>,
            },
            {
              field: "extraArgs",
              need: "optional",
              defaultValue: "[]",
              children: <>Extra argv appended to the selected CLI invocation.</>,
            },
            {
              field: "plugins",
              need: "optional",
              defaultValue: "[]",
              children: <>Plugin selectors or modules installed by the selected CLI.</>,
            },
          ]}
        />

        <h3 id="built-in-harnesses">Built-in harnesses</h3>
        <p>
          Every built-in runs in Room A inside the benchmark image with its pinned CLI layered on top. Metabench
          prepares a Metabench-owned seed, clones a disposable CLI home for each timed repeat, runs the CLI in
          <code>/workspace</code>, and parses its event stream for completion and usage. The Room B judge image does
          not receive the harness CLI layer.
        </p>
        <p>
          Login and configured plugin, marketplace, and MCP setup commands run inside the composed harness image with
          only that owned seed mounted and an explicit environment. Local marketplace sources are copied into the seed;
          no extension setup runs against the ambient host filesystem. Extensions still receive harness credentials,
          so install only extensions you trust.
        </p>
        <div className="doc-table">
          <div>
            <b><code>codex</code></b>
            <p>
              A stored profile for <code>codex exec</code>. It defaults to <code>gpt-6-astra</code> with ultra reasoning,
              creates a fresh <code>CODEX_HOME</code>, copies only the standard <code>auth.json</code> when present and
              otherwise logs in with an API token, and installs only extensions declared by the profile or environment.
            </p>
          </div>
          <div>
            <b><code>grok</code></b>
            <p>
              A stored profile for the native xAI Grok CLI (<code>grok -p</code>). It defaults to{" "}
              <code>grok-4.6</code> at high reasoning effort, creates an isolated <code>GROK_HOME</code>, copies only the
              standard <code>auth.json</code> when present and otherwise uses <code>XAI_API_KEY</code>. Token and USD
              usage come from the stream&apos;s end event.
            </p>
          </div>
          <div>
            <b><code>kimicode</code></b>
            <p>
              A stored profile for Kimi Code CLI v2.1.1. It defaults to <code>kimi-k3</code> at max effort with its
              1M-token context, creates an isolated <code>KIMI_CODE_HOME</code>, and maps the selected model to Kimi's explicit
              <code>KIMI_MODEL_*</code> API channel. The composed image guarantees Node 22.19+ and
              <code>ripgrep</code>. Subscription/OAuth credentials and <code>api.kimi.com</code> are rejected.
            </p>
          </div>
          <div>
            <b><code>musecode</code></b>
            <p>
              A stored profile for Meta&apos;s native Muse Code CLI (<code>muse exec --json --yolo</code>). It defaults
              to <code>muse-wonder-1.0</code> at high reasoning effort with <code>--contributor-mode off</code> to
              retain the requested checkpoint, installs the pinned binary after checking its
              sha256 against Meta&apos;s release manifest, creates isolated XDG config and data homes, copies only a
              file-backed Muse <code>auth.json</code> when present and otherwise uses <code>META_API_KEY</code>. The
              JSON stream has no usage, so tokens come from the session logs of the agent, its subagents, and
              reminder agents when their logs exist. The pinned CLI can omit skill-reminder logs; Metabench
              retains the captured counts, marks those runs <code>usage_complete: false</code>, and excludes
              their token and cost values from comparable statistics. Muse reports no USD; with complete
              capture, reports compute cost from published token rates. The subscription-only <code>muse-wonder-full-1.0</code> has no
              per-token price, so it is priced at Muse Wonder&apos;s API rates as an API-equivalent estimate.
            </p>
          </div>
          <div>
            <b><code>antigravity</code></b>
            <p>
              A stored profile for Google&apos;s native Antigravity CLI (<code>agy -p --output-format stream-json</code>).
              It defaults to <code>gemini-4-argon</code> at high effort (Argon accepts low, medium, and high), installs
              the pinned binary after checking its sha512, and runs it with <code>HOME</code> set to a disposable home
              holding only the CLI&apos;s OAuth token file. Tokens come from the stream&apos;s result usage; a run cut
              short sums its finished steps and is marked <code>usage_complete: false</code>. agy reports no USD; with
              complete capture, Argon is priced at Google&apos;s API rate as an API-equivalent estimate.
            </p>
          </div>
          <div>
            <b><code>claude-code</code></b>
            <p>
              A stored profile for <code>claude -p</code>. It defaults to <code>claude-fable-5-1</code> at max effort,
              creates an isolated <code>CLAUDE_CONFIG_DIR</code>, copies only a standard file-backed credential when
              needed, and bundles no plugins or skills. Explicit settings can still add them.
            </p>
          </div>
          <div>
            <b><code>claude-code-omc</code></b>
            <p>
              The Claude Code adapter plus the pinned <code>oh-my-claudecode</code> marketplace and plugin. Metabench
              installs the plugin into the isolated config directory before timed repeats.
            </p>
          </div>
          <div>
            <b><code>opencode</code></b>
            <p>
              A stored profile for <code>opencode run --format json</code>. It defaults to{" "}
              <code>openrouter/moonshotai/kimi-k3</code> through OpenRouter, and its <code>allowHosts</code> admit only
              OpenRouter, <code>models.opencode.ai</code>, <code>models.dev</code>, and the npm registry. It creates isolated config and data directories,
              copies standard stored auth when provider env is absent, and applies the supplied{" "}
              <code>opencode.json</code>, skills, plugins, and agent. Select{" "}
              <code>openrouter/deepseek/deepseek-v4.1-flash</code> with <code>--model</code> for the shipped
              DeepSeek Flash V4.1 configuration at max reasoning effort.
            </p>
          </div>
          <div>
            <b><code>cursor</code></b>
            <p>
              A shipped custom bundle for the Cursor Agent CLI. It installs the pinned CLI, runs it headless through a
              wrapper, and defaults to <code>grok-4.7-xhigh</code>. It needs <code>CURSOR_API_KEY</code>; Cursor reports
              tokens but no dollar figure, so cost stays unavailable.
            </p>
          </div>
          <div>
            <b><code>deepseek</code></b>
            <p>
              A shipped custom bundle for DeepSeek Harness (<code>dsh</code>). It installs the pinned developer
              preview, runs the headless JSON profile in an isolated <code>DSH_HOME</code>, and defaults to{" "}
              <code>openrouter/deepseek/deepseek-v4.1-flash</code> at max reasoning effort. It needs{" "}
              <code>OPENROUTER_API_KEY</code>; <code>--model</code> selects another OpenRouter model and retains
              max effort. A wrapper records journal usage across parent and subagent calls. The CLI does not report
              raw USD cost; complete token capture enables comparable cost from the versioned DeepSeek off-peak
              reference prices, separately from the actual OpenRouter bill.
            </p>
          </div>
        </div>
        <CodeBlock>{`# DeepSeek's own dsh harness (OPENROUTER_API_KEY)
metabench run --harness deepseek --benchmark examples/sha256-node

# The same DeepSeek Flash V4.1 model through OpenCode, at max effort
metabench run --harness opencode --benchmark examples/sha256-node \\
  --model openrouter/deepseek/deepseek-v4.1-flash`}</CodeBlock>
        <p>
          <code>metabench harness list</code> shows these profiles. A run that selects all adapters includes every one
          of them.
        </p>

        <h3 id="authentication">Authentication</h3>
        <p>
          Built-in precedence is exported variables, then unset values from <code>.env</code> in the invocation
          directory (or <code>METABENCH_ENV_FILE</code>), then the CLI's standard credential file where supported.
          Codex, Grok, and Muse Code are the exception: they prefer the standard credential file
          (<code>~/.codex/auth.json</code>, <code>~/.grok/auth.json</code>, <code>~/.config/muse/auth.json</code>) and
          fall back to API-key variables only when it is missing. For
          each repeat, Metabench copies only the required artifact into a disposable Room A home with mode 0600. Kimi
          Code instead requires its explicit env-only API channel. Keep credential files out of version control.
        </p>
        <div className="doc-table">
          <div>
            <b>Codex</b>
            <p>
              Copies <code>{"${CODEX_HOME:-~/.codex}/auth.json"}</code> (ChatGPT plan or file-backed login) when present;{" "}
              <code>OPENAI_API_KEY</code> and <code>CODEX_ACCESS_TOKEN</code> are then not forwarded. Otherwise
              Metabench runs <code>codex login</code> with <code>OPENAI_API_KEY</code> (preferred) or{" "}
              <code>CODEX_ACCESS_TOKEN</code> to seed the isolated home inside the composed harness image. An
              authenticated explicit <code>METABENCH_CODEX_HOME</code> can be used as the credential source and needs no
              login step.
            </p>
          </div>
          <div>
            <b>Grok</b>
            <p>
              Copies <code>~/.grok/auth.json</code> (subscription/OIDC login) or an authenticated{" "}
              <code>METABENCH_GROK_HOME</code> when present; <code>XAI_API_KEY</code> is then not forwarded. Otherwise
              set <code>XAI_API_KEY</code> from the xAI console.
            </p>
          </div>
          <div>
            <b>Cursor</b>
            <p>
              Set <code>CURSOR_API_KEY</code> to a Cursor dashboard API key. A host browser login is not copied into the
              container.
            </p>
          </div>
          <div>
            <b>DeepSeek Harness</b>
            <p>
              Set <code>OPENROUTER_API_KEY</code> for the shipped <code>deepseek</code> bundle, whose default model
              is DeepSeek Flash V4.1 through OpenRouter. The wrapper creates an isolated <code>DSH_HOME</code> for
              every run; a host dsh login or configuration is not copied into the container. This bundle uses the
              OpenRouter route and does not forward <code>DEEPSEEK_API_KEY</code>.
            </p>
          </div>
          <div>
            <b>Kimi Code</b>
            <p>
              Set <code>KIMI_MODEL_API_KEY</code>. The built-in profile supplies the K3 model, API base, and provider
              type; optional <code>KIMI_MODEL_BASE_URL</code>, <code>KIMI_MODEL_PROVIDER_TYPE</code>, and
              <code>KIMI_MODEL_NAME</code> (or <code>METABENCH_KIMICODE_MODEL</code>) override those defaults. The
              endpoint must permit automated use; Metabench does not copy Kimi subscription/OAuth credentials and
              rejects <code>api.kimi.com</code>. Token usage comes from the Kimi journal, while absent
              machine-readable USD pricing leaves raw adapter cost unavailable; reports compute comparable K3 cost
              from Kimi&apos;s published token rates.
            </p>
          </div>
          <div>
            <b>Muse Code</b>
            <p>
              Copies <code>{"${XDG_CONFIG_HOME:-~/.config}/muse/auth.json"}</code> or an authenticated{" "}
              <code>METABENCH_MUSECODE_HOME</code> (a Muse config directory containing <code>auth.json</code>) when
              present; <code>META_API_KEY</code> is then neither forwarded nor inherited from the host shell. Otherwise
              set <code>META_API_KEY</code> to a Model API key from dev.meta.ai. The subscription-only{" "}
              <code>muse-wonder-full-1.0</code> needs the subscription-bound key a Linux <code>muse login</code> stores
              in <code>~/.config/muse/auth.json</code>: supply that directory through{" "}
              <code>METABENCH_MUSECODE_HOME</code> or its <code>providers.meta.api_key</code> as{" "}
              <code>META_API_KEY</code>. A macOS login keeps the secret in the Keychain, so its <code>auth.json</code>{" "}
              is ignored.
            </p>
          </div>
          <div>
            <b>Antigravity</b>
            <p>
              Uses only the CLI&apos;s OAuth token file. <code>METABENCH_ANTIGRAVITY_OAUTH_TOKEN</code> (that file&apos;s
              JSON on one line) wins and is how cloud workers, which receive only the env file, authenticate; it is
              never forwarded. Otherwise Metabench copies{" "}
              <code>~/.gemini/antigravity-cli/antigravity-oauth-token</code> or the one in{" "}
              <code>METABENCH_ANTIGRAVITY_HOME</code>. The copy stays writable because agy rewrites it on refresh.
            </p>
          </div>
          <div>
            <b>Claude Code variants</b>
            <p>
              Set <code>ANTHROPIC_API_KEY</code>, <code>ANTHROPIC_AUTH_TOKEN</code>, or
              <code>CLAUDE_CODE_OAUTH_TOKEN</code>. <code>CLAUDE_CODE_USE_BEDROCK</code> and
              <code>CLAUDE_CODE_USE_VERTEX</code> count only when a named profile declares the flag in
              <code>authEnv</code> together with its AWS or Google credential variables (or bakes them into the image);
              an undeclared host flag is ignored.
              Without explicit auth, Metabench
              copies <code>{"${CLAUDE_CONFIG_DIR:-~/.claude}/.credentials.json"}</code> when present. On macOS a
              Keychain-only login is read into the isolated home; if that fails, set an environment token.
            </p>
          </div>
          <div>
            <b>opencode</b>
            <p>
              Set the selected provider's key, such as <code>OPENAI_API_KEY</code>, <code>ANTHROPIC_API_KEY</code>,
              <code>OPENROUTER_API_KEY</code>, or <code>GEMINI_API_KEY</code>. Other forwarded provider variables include
              Groq, xAI, Mistral, DeepSeek, Cerebras, Together, and Fireworks. Provider configuration can select a
              provider, but it does not forward an arbitrary credential variable. Without provider env, Metabench
              copies <code>{"${XDG_DATA_HOME:-~/.local/share}/opencode/auth.json"}</code>. The built-in profile routes
              through OpenRouter, so set <code>OPENROUTER_API_KEY</code>; under <code>network.mode: "model-apis"</code>{" "}
              its <code>allowHosts</code> block other providers, so use another provider through a profile that lists
              its hosts. For a profile without <code>allowHosts</code>, stored auth enables the built-in provider host
              set because Metabench does not inspect the credential file to infer its provider.
            </p>
          </div>
        </div>
        <CodeBlock>{`# .env — do not commit
OPENAI_API_KEY=...
ANTHROPIC_API_KEY=...
XAI_API_KEY=...
META_API_KEY=...
CURSOR_API_KEY=...
KIMI_MODEL_API_KEY=...
# KIMI_MODEL_BASE_URL=https://your-endpoint.example/v1
# KIMI_MODEL_NAME=kimi-k3
OPENROUTER_API_KEY=...`}</CodeBlock>
        <p>
          Container runs forward explicit credentials through a temporary mode-0600 env file rather than CLI arguments;
          cleanup removes it even if runtime image creation fails. Named setup and agent containers plus throwaway
          workspace images use checked removal; an unconfirmed cleanup prevents a clean harness exit. To use an
          existing home as the credential source, set{" "}
          <code>METABENCH_CODEX_HOME</code>, <code>METABENCH_GROK_HOME</code>, <code>METABENCH_MUSECODE_HOME</code>,{" "}
          <code>METABENCH_ANTIGRAVITY_HOME</code>, <code>METABENCH_CLAUDE_CONFIG_DIR</code>, or{" "}
          <code>METABENCH_OPENCODE_HOME</code>. Codex keyring-only and
          macOS Muse Code Keychain logins need an environment token, or an explicit home containing{" "}
          <code>auth.json</code>.
        </p>
        <p>
          These controls reduce exposure; the agent process still receives credentials. Metabench redacts exact matches
          for known secret values before writing persisted outputs, including content, entry names, symlink targets, and
          returned report values. Raw-scrubbed credential values must be at least 12 UTF-8 bytes and not numeric or
          trivially common; unsafe-short values are rejected before launch. Transformed, encoded, or reconstructed values
          are not guaranteed to be removed. Use
          dedicated, revocable, least-privilege credentials. Stronger secrecy requires an external
          credential broker that keeps reusable secrets outside the agent and grants scoped, short-lived access.
        </p>

        <h3>Custom harness</h3>
        <p>A self-contained bundle that ships its own <code>Dockerfile</code> and invocation <code>command</code>. <code>{"{{PROMPT}}"}</code> is replaced with the prompt; <code>envFile</code> forwards a dotenv file and <code>authEnv</code> names shell/caller-dotenv overrides.</p>
        <CodeBlock>{`{
  "name": "cursor",
  "type": "custom",
  "model": "grok-4.7-xhigh",
  "version": "2026.10.01-e373342",
  "dockerfile": "Dockerfile",
  "command": ["/usr/local/bin/metabench-cursor"],
  "authEnv": ["CURSOR_API_KEY"],
  "allowHosts": ["*.cursor.sh", "*.cursor.com", "*.cursorapi.com"]
}`}</CodeBlock>
        <p>
          Relative <code>envFile</code> paths resolve from the harness bundle; <code>~</code> and absolute paths are
          supported. Prefer an external secret file. A bundle-relative file enters the Docker build context and should
          be excluded with <code>.dockerignore</code> before broad <code>COPY</code> instructions.
        </p>
        <p>
          To report tokens/USD, have the command write the{" "}
          <a href={hrefTo("run-json")}>run metrics</a> to <code>$METABENCH_RUN</code>;
          without it, cost is wall-clock only (measured by Metabench outside the harness).
        </p>
      </section>
      )}

      {page === "run-json" && (
      <section id="run-json" className="doc-section">
        <h2>run.json</h2>
        <p>
          Metabench finalizes one <code>run.json</code> from every harness adapter before grading.
          Built-in adapters derive metrics from CLI streams or native usage logs. A custom harness writes the same
          canonical metrics to <code>$METABENCH_RUN</code>; Metabench adds timing, status, identity,
          and provenance around them. The agent can write that path too, so the wrapper must delete it after the CLI
          exits and before writing its own payload (as <code>harnesses/cursor/run.mjs</code> does).
        </p>
        <CodeBlock>{`{
  "tokens_in": 1300,
  "tokens_out": 340,
  "cache_read_tokens": 500,
  "cache_creation_tokens": 20,
  "cost_usd": 0.06,
  "models": [
    { "model": "gpt-5.5", "tokens_in": 1200, "tokens_out": 300,
      "cache_read_tokens": 0, "cache_creation_tokens": 0, "cost_usd": 0.05 },
    { "model": "gpt-5.4-mini", "tokens_in": 100, "tokens_out": 40,
      "cache_read_tokens": 500, "cache_creation_tokens": 20, "cost_usd": 0.01 }
  ]
}`}</CodeBlock>
        <FieldTable
          rows={[
            {
              field: "tokens_in / tokens_out",
              need: "required",
              defaultValue: "none",
              children: <><code>tokens_in</code> is non-cached input; output includes provider-billed reasoning tokens.</>,
            },
            {
              field: "cache_read_tokens / cache_creation_tokens",
              need: "required",
              defaultValue: "none",
              children: <>Authoritative flat cache-token totals for the run.</>,
            },
            {
              field: "cost_usd",
              need: "optional",
              defaultValue: "omitted",
              children: <>Authoritative raw USD total. Omit it when the harness has no machine-readable dollar figure.</>,
            },
            {
              field: "models",
              need: "optional",
              defaultValue: "omitted",
              children: <>Per-model breakdown using the same token fields. Each entry may omit <code>cost_usd</code>.</>,
            },
            {
              field: "usage_complete",
              need: "optional",
              defaultValue: "true",
              children: <>Set to <code>false</code> when capture is missing or partial. Counters remain diagnostic; token, model, and derived-cost statistics exclude the repeat. Raw USD availability depends independently on whether <code>cost_usd</code> was reported.</>,
            },
          ]}
        />
        <p>
          Metabench validates the custom payload and removes its reserved workspace file before
          diffing or grading. A missing or malformed payload leaves token totals unreported and
          dollar cost unavailable. Omitting only <code>cost_usd</code> preserves the reported token
          totals while marking dollar cost unavailable. Wall clock is always measured outside the
          harness.
        </p>
        <h4>The per-repeat artifact</h4>
        <p>
          The persisted record owns all non-judge data. It is written before grading so spend
          survives a judge infrastructure error, then rewritten with the final exit reason.
        </p>
        <CodeBlock>{`{
  "schema": "metabench/run/v1",
  "run_id": "20260710-...",
  "repeat_index": 0,
  "benchmark": { "suite": "examples", "task": "sha256-node", "instruction": "default", "...": "..." },
  "harness": { "name": "codex", "type": "codex", "version": "0.160.1", "model": "gpt-6-astra" },
  "run_cost": {
    "wall_clock_seconds": 41.2,
    "adapter_reported_wall_clock_seconds": 40.9,
    "tokens_in": 1300,
    "tokens_out": 340,
    "cache_read_tokens": 500,
    "cache_creation_tokens": 0,
    "cost_usd": 0,
    "cost_usd_available": false,
    "exit_reason": "success"
  },
  "artifacts": { "judge": "judge.json" }
}`}</CodeBlock>
        <p>
          <code>wall_clock_seconds</code> is authoritative and measured by the orchestrator around
          the agent run; the harness-reported figure is kept alongside as{" "}
          <code>adapter_reported_wall_clock_seconds</code> for cross-checking only. Cross-harness
          comparable cost is not persisted — reports derive it at read time from the raw tokens ×
          the versioned price table. <code>cost_usd_available</code> is omitted when the raw USD
          total is known; a value of <code>false</code> marks <code>cost_usd: 0</code> as a numeric
          placeholder that aggregators exclude rather than treating it as a free run. Separately,
          <code>usage_complete: false</code> means token capture is missing or partial. The raw
          counters stay in the repeat for diagnostics, but token, model, and derived-cost statistics
          exclude it. Raw-dollar statistics remain controlled independently by
          <code>cost_usd_available</code>.
        </p>
      </section>
      )}

      {page === "judge-json" && (
      <section id="judge-json" className="doc-section">
        <h2>judge.json</h2>
        <p>
          The judge writes this JSON shape to <code>$METABENCH_OUT</code> in a private output
          directory. Metabench validates it, fills defaults such as <code>duration: 0</code>, and writes the
          normalized result to the repeat directory; no host provenance is added.
        </p>
        <CodeBlock>{`{
  "completion": 0.775,
  "score": 77.5,
  "duration": 0.12
}`}</CodeBlock>
        <FieldTable
          rows={[
            {
              field: "completion",
              need: "required",
              defaultValue: "none",
              children: <>Correctness as a <code>0.0</code>–<code>1.0</code> fraction (<code>1.0</code> = perfect, <code>0.0</code> = total failure). The sole correctness signal a benchmark emits.</>,
            },
            {
              field: "score",
              need: "optional",
              defaultValue: "omitted",
              children: <>Benchmark-specific deterministic scalar. Only include it when the task has a meaningful extra metric.</>,
            },
            {
              field: "duration",
              need: "optional",
              defaultValue: "0",
              children: <>Judge-measured duration for the checks, in seconds.</>,
            },
            {
              field: "details",
              need: "optional",
              defaultValue: "omitted",
              children: <>Flat breakdown object whose values are finite numbers, strings, or booleans (no nesting). Carried into <code>correctness.details</code>; informational only, never scored.</>,
            },
          ]}
        />
      </section>
      )}

      {page === "report-json" && (
      <section id="report-json" className="doc-section">
        <h2>report.json</h2>
        <p>
          <code>metabench report merge</code> writes this file. It holds only the raw per-repeat
          joined results — no summaries, derived cost, or charts. Collection joins each
          <code>run.json</code> metadata/cost record with its sibling <code>judge.json</code>
          correctness output. The viewer aggregates those results, prices cost from complete raw
          token captures, and builds charts when opened.
        </p>
        <CodeBlock>{`{
  "schema": "metabench/report/v1",
  "generated_at": "2026-07-08T12:00:00.000Z",
  "results": []
}`}</CodeBlock>
        <FieldTable
          rows={[
            {
              field: "schema",
              need: "required",
              defaultValue: "none",
              children: <>Must be <code>metabench/report/v1</code>.</>,
            },
            {
              field: "generated_at",
              need: "required",
              defaultValue: "current time",
              children: <>ISO timestamp for when the report was generated or merged.</>,
            },
            {
              field: "results",
              need: "required",
              defaultValue: "[]",
              children: <>Raw <code>metabench/result/v1</code> repeats produced by joining sibling <code>run.json</code> and <code>judge.json</code> records, deduped. Every derived view is computed from these at read time.</>,
            },
          ]}
        />
      </section>
      )}
    </DocsShell>
  );
}

function PrerequisitesPage() {
  return (
    <DocsShell>
      <PageIntro kicker="docs" title="Prerequisites" />
      <section id="prerequisites" className="doc-section">
        <h2>Node.js</h2>
        <p>Node.js 24 or newer is required to run the Metabench CLI.</p>
        <CodeBlock>{`node --version`}</CodeBlock>
        <h2>Docker</h2>
        <p>
          Metabench builds an image and runs every benchmark in a container, so Docker is required —
          there is no host-execution mode.{" "}
          <a href="https://docs.docker.com/get-docker/" target="_blank" rel="noreferrer">
            Install Docker
          </a>{" "}
          and make sure the daemon is running before you run anything.
        </p>
        <CodeBlock>{`docker info`}</CodeBlock>
        <p>
          If that prints the server details, the <code>docker</code> command and its daemon are ready.
          If it fails with "Cannot connect to the Docker daemon", start{" "}
          <a href="https://www.docker.com/products/docker-desktop/" target="_blank" rel="noreferrer">
            Docker Desktop
          </a>{" "}
          (or your engine) and try again.
        </p>
        <h2>Git</h2>
        <p>
          Benchmarks whose workspace is a Git repository (<code>workspace.type: "git"</code>) clone it on the host, so
          they also need <code>git</code> on your <code>PATH</code>.
        </p>
        <CodeBlock>{`git --version`}</CodeBlock>
        <p>Next: <a href={hrefTo("docker")}>see how each run is split across two isolated Docker rooms</a>.</p>
      </section>
    </DocsShell>
  );
}

function DockerPage() {
  return (
    <DocsShell>
      <PageIntro
        kicker="start"
        title="Two clean rooms. One benchmark image."
        text="Metabench gives the agent and the judge the same pinned toolchain without letting them share trust or workspace state."
      />
      <section id="docker-isolation" className="doc-section">
        <h2>How a benchmark becomes two containers</h2>
        <p>
          The benchmark <code>Dockerfile</code> produces one base image. Metabench uses that image twice: Room A adds
          the harness and lets the agent solve; Room B stays harness-free and grades only the declared output.
        </p>

        <div className="doc-docker-flow" role="group" aria-label="Metabench Docker isolation flow">
          <article className="doc-image-card">
            <span className="doc-system-label">build once</span>
            <div>
              <h3>Benchmark image</h3>
              <p>Pinned operating system, compilers, dependencies, and language toolchain.</p>
            </div>
            <div className="doc-image-layers" role="group" aria-label="Benchmark image inputs">
              <code>Dockerfile</code>
              <code>OS + packages</code>
              <code>toolchain</code>
            </div>
          </article>

          <div className="doc-flow-down" aria-hidden="true">
            <span>same benchmark image · separate runtime roles</span>
          </div>

          <div className="doc-container-grid">
            <article className="doc-container-card doc-container-card--agent">
              <span className="container-tab">room A · agent</span>
              <header className="doc-container-head">
                <span className="doc-room-letter">A</span>
                <div>
                  <span className="doc-system-label">solve</span>
                  <h3>Harness container</h3>
                </div>
              </header>
              <ul className="doc-layer-stack">
                <li>Benchmark agent-stage image</li>
                <li>Harness CLI + isolated auth/config</li>
                <li>Per-repeat <code>/workspace</code></li>
              </ul>
              <p className="doc-container-boundary">No judge folder, fixtures, or <code>/benchmark</code> mount.</p>
            </article>

            <div className="doc-container-transfer" role="group" aria-label="Only declared output files move from Room A to Room B">
              <span>copy only</span>
              <b aria-hidden="true">→</b>
              <code>output.files</code>
            </div>

            <article className="doc-container-card doc-container-card--judge">
              <span className="container-tab">room B · judge</span>
              <header className="doc-container-head">
                <span className="doc-room-letter">B</span>
                <div>
                  <span className="doc-system-label">measure</span>
                  <h3>Judge container</h3>
                </div>
              </header>
              <ul className="doc-layer-stack">
                <li>Same benchmark image, no harness CLI</li>
                <li>Fresh scaffolding + declared outputs</li>
                <li>Judge + fixtures under <code>/benchmark</code></li>
              </ul>
              <p className="doc-container-boundary">Network is disabled by default; the agent's workspace is absent.</p>
            </article>
          </div>

          <div className="doc-result-strip" role="group" aria-label="Run and judge records are joined into a report">
            <span>records</span>
            <code>run.json</code>
            <b>+</b>
            <code>judge.json</code>
            <b>→</b>
            <code>report.json</code>
          </div>
        </div>

        <h3>What the boundary guarantees</h3>
        <div className="doc-columns doc-columns--three">
          <article>
            <span>local isolation</span>
            <p>Room A has no judge, fixture, reference-answer, or <code>/benchmark</code> mount.</p>
          </article>
          <article>
            <span>clean grade</span>
            <p>The judge sees a fresh workspace containing only the files the benchmark accepts.</p>
          </article>
          <article>
            <span>same toolchain</span>
            <p>Both roles derive from the benchmark image, so build dependencies stay comparable.</p>
          </article>
        </div>
        <p>
          Benchmarks can opt into <code>output.includeWorkspace</code> for multi-file solutions, but that deliberately
          weakens the file boundary by copying Room A's full workspace. Fixtures still remain outside agent control.
        </p>
        <p>
          Non-mounting does not make public fixtures secret. The default <code>model-apis</code> policy blocks direct
          non-model egress, but it filters by CONNECT hostname only (no TLS/SNI inspection), so an allowlisted host on a
          shared CDN can front other origins and the proxy is not a secrecy boundary. Fixtures ship in git and in the npm
          package; cases that must remain secret belong outside both and must be injected only into Room B.
        </p>

        <h3>Cleanup after the run</h3>
        <p>
          By default Metabench cleans up after itself: each per-run container and per-repeat scratch image is removed
          as soon as its stage or repeat finishes, while the cached benchmark and composed agent images are kept so the
          next run reuses them. <code>metabench run --cleanup &lt;mode&gt;</code> picks a different policy:
        </p>
        <ul className="doc-list">
          <li><code>container</code> (default) — remove per-run containers and scratch images; keep the cached benchmark/agent images.</li>
          <li><code>full</code> — additionally remove every image the run built, once the whole run (or matrix) finishes.</li>
          <li><code>none</code> — keep per-run containers and their images in place for debugging.</li>
        </ul>
        <p>
          Even with <code>none</code>, a timed-out container is still stopped (without being removed) and the egress
          gateway's proxy container and network are always torn down — those are live infrastructure, not run artifacts.
          Note that a kept agent container's recorded config includes any auth environment forwarded to the harness
          (visible via <code>docker inspect</code>), so <code>none</code> is for local debugging only. Leftovers from an
          earlier <code>none</code> run can also block a later <code>full</code> run from reclaiming the cached images
          on some Docker engines ("image has dependent child images") — remove them with <code>docker rm</code> /{" "}
          <code>docker rmi</code> first.
        </p>
        <p>Next: <a href={hrefTo("tutorial-run")}>run one benchmark and expand it to multiple harnesses</a>.</p>
      </section>
    </DocsShell>
  );
}

function TroubleshootingPage() {
  return (
    <DocsShell>
      <PageIntro kicker="docs" title="Troubleshooting" />
      <section id="troubleshooting" className="doc-section">
        <h2>Troubleshooting</h2>
        <ul className="doc-list">
          <li>Docker must be running. Metabench does not support host-only benchmark execution.</li>
          <li>Missing declared output files become agent errors. Check <code>output.files</code>.</li>
          <li>Invalid <code>judge.json</code> is an infra error. Failed answers belong in the JSON, not the exit code.</li>
          <li>Mixed benchmark content, network policy, or model identity makes report rows less comparable.</li>
        </ul>
      </section>
    </DocsShell>
  );
}

function App() {
  if (page === "tutorials") return <TutorialsIndexPage />;
  if (
    page === "tutorial-run" ||
    page === "tutorial-compare" ||
    page === "tutorial-benchmark" ||
    page === "tutorial-judge" ||
    page === "tutorial-harness"
  ) {
    return <TutorialPage />;
  }
  if (page === "overview") return <OverviewPage />;
  if (page === "prerequisites") return <PrerequisitesPage />;
  if (page === "docker") return <DockerPage />;
  if (page === "commands") return <CommandsPage />;
  if (page === "troubleshooting") return <TroubleshootingPage />;
  if (page === "reference") return <ReferenceIndexPage />;
  return <ReferencePage />;
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
