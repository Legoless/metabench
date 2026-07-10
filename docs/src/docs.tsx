import { StrictMode, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";
import "./docs.css";

type ReferenceSlug =
  | "benchmark-json"
  | "harness-json"
  | "run-json"
  | "result-json"
  | "report-json";
type TutorialSlug =
  | "tutorial-compare"
  | "tutorial-benchmark"
  | "tutorial-judge"
  | "tutorial-harness";
type Page = "overview" | "prerequisites" | "commands" | "tutorials" | "troubleshooting" | "reference" | ReferenceSlug | TutorialSlug;

// Each reference topic is its own page under /docs/reference/<slug>/.
const REFERENCE_TOPICS: Array<{ slug: ReferenceSlug; label: string; description: string }> = [
  { slug: "benchmark-json", label: "benchmark.json", description: "Benchmark manifest fields and defaults." },
  { slug: "harness-json", label: "harness.json", description: "Harness profile fields for built-in and custom adapters." },
  { slug: "run-json", label: "run.json", description: "Harness-run cost record — the $METABENCH_RUN_REPORT report and the per-repeat artifact." },
  { slug: "result-json", label: "result.json", description: "Judge output written to METABENCH_OUT for one repeat." },
  { slug: "report-json", label: "report.json", description: "Merged report entries the viewer derives charts from." },
];

const TUTORIAL_TOPICS: Array<{ slug: TutorialSlug; id: string; label: string }> = [
  { slug: "tutorial-compare", id: "compare", label: "Compare harnesses" },
  { slug: "tutorial-benchmark", id: "benchmark", label: "Create a benchmark" },
  { slug: "tutorial-judge", id: "judge", label: "Write a judge" },
  { slug: "tutorial-harness", id: "harness", label: "Pin a harness" },
];

// Directory of each page relative to the docs root (/docs/); reference topics
// nest one level deeper under reference/.
const PAGE_DIR: Record<Page, string> = {
  overview: "",
  prerequisites: "prerequisites",
  commands: "commands",
  tutorials: "tutorials",
  troubleshooting: "troubleshooting",
  "tutorial-compare": "tutorials/compare",
  "tutorial-benchmark": "tutorials/benchmark",
  "tutorial-judge": "tutorials/judge",
  "tutorial-harness": "tutorials/harness",
  reference: "reference",
  "benchmark-json": "reference/benchmark-json",
  "harness-json": "reference/harness-json",
  "run-json": "reference/run-json",
  "result-json": "reference/result-json",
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
        { href: link("commands", "commands"), label: "Commands", page: "commands" },
        { href: link("troubleshooting", "troubleshooting"), label: "Troubleshooting", page: "troubleshooting" },
      ],
    },
    {
      title: "Reference",
      links: REFERENCE_TOPICS.map((t) => ({ href: link(t.slug, t.slug), label: t.label, page: t.slug })),
    },
    {
      title: "Tutorials",
      links: TUTORIAL_TOPICS.map((t) => ({ href: link(t.slug, t.id), label: t.label, page: t.slug })),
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
                <a className={item.page === page ? "active" : ""} key={item.href} href={item.href}>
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
        text="Start with one harness and one benchmark. Add matrix runs, new benchmarks, judges, and harness profiles only when the simple run works."
      />

      <section className="doc-section">
        <ul className="doc-list">
          {TUTORIAL_TOPICS.map((t) => (
            <li key={t.slug}>
              <a href={hrefTo(t.slug)}>{t.label}</a>
            </li>
          ))}
        </ul>
      </section>
    </DocsShell>
  );
}

function TutorialPage() {
  if (
    page !== "tutorial-compare" &&
    page !== "tutorial-benchmark" &&
    page !== "tutorial-judge" &&
    page !== "tutorial-harness"
  ) {
    return <TutorialsIndexPage />;
  }

  return (
    <DocsShell>
      <PageIntro kicker="tutorials" title={tutorialTitle(page)} />

      {page === "tutorial-compare" && (
      <section id="compare" className="doc-section">
        <h2>Compare Harnesses</h2>
        <p>Run the same benchmark against each harness, then build a report from the saved results.</p>
        <CodeBlock>{`metabench run --harness codex --benchmark examples/sha256-node
metabench run --harness claude-code --benchmark examples/sha256-node
metabench report merge results --out results/report`}</CodeBlock>
        <p>
          Run <code>metabench report view results/report</code>. Compare completion first; compare score only on
          score-bearing benchmarks.
        </p>
      </section>
      )}

      {page === "tutorial-benchmark" && (
      <section id="benchmark" className="doc-section">
        <h2>Create A Benchmark</h2>
        <p>
          Put project benchmarks under <code>.metabench/benchmarks/&lt;suite&gt;/&lt;task&gt;/</code>.
          A minimal benchmark has these files:
        </p>
        <div className="doc-file-grid">
          <code>benchmark.json</code>
          <code>prompt.md</code>
          <code>workspace/</code>
          <code>judge/run.sh</code>
          <code>Dockerfile</code>
        </div>
        <CodeBlock>{`{
  "suite": "examples",
  "id": "sha256-node",
  "language": "javascript",
  "output": { "files": ["build.sh"] }
}`}</CodeBlock>
        <p>
          Validate before running:{" "}
          <code>metabench benchmark validate examples/sha256-node</code>.
        </p>
      </section>
      )}

      {page === "tutorial-judge" && (
      <section id="judge" className="doc-section">
        <h2>Write The Judge</h2>
        <p>
          The judge builds or runs the agent output and writes JSON to <code>$METABENCH_OUT</code>.
          Exit zero when the judge ran cleanly, even if the answer failed.
        </p>
        <CodeBlock>{`{
  "completion": 0.77,
  "score": 78,
  "duration": 0.12
}`}</CodeBlock>
        <FieldTable
          rows={[
            {
              field: "completion",
              need: "required",
              defaultValue: "none",
              children: <>Correctness as a <code>0.0</code>–<code>1.0</code> fraction (<code>1.0</code> = perfect, <code>0.0</code> = total failure). The judge's sole required signal.</>,
            },
            {
              field: "score",
              need: "optional",
              defaultValue: "omitted",
              children: <>Benchmark-specific deterministic scalar. Include it only when the task has a meaningful extra metric; otherwise omit it.</>,
            },
            {
              field: "score_label",
              need: "optional",
              defaultValue: "omitted",
              children: <>Human-readable label for <code>score</code>, such as <code>geometry</code>.</>,
            },
            {
              field: "duration",
              need: "optional",
              defaultValue: "0",
              children: <>Judge-measured duration for the checks, in seconds.</>,
            },
          ]}
        />
        <p>
          Read fixtures from <code>$METABENCH_INPUTS</code>. The solver never sees that folder in Room A.
        </p>
      </section>
      )}

      {page === "tutorial-harness" && (
      <section id="harness" className="doc-section">
        <h2>Pin A Harness Profile</h2>
        <p>
          Built-ins cover Codex, Claude Code, and opencode. Create a profile when you need a pinned model,
          skills, plugins, config, or extra CLI args.
        </p>
        <CodeBlock>{`metabench harness create codex-local --type codex --model gpt-5.5
metabench harness validate codex-local
metabench run --harness codex-local --benchmark examples/sha256-node`}</CodeBlock>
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
          <code>metabench</code> has four command groups — <code>run</code>, <code>report</code>,{" "}
          <code>benchmark</code>, and <code>harness</code>. The global options apply to every command; add{" "}
          <code>--help</code> to any command for its own usage.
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
            <b>Run a matrix</b>
            <code>metabench run --all --results-dir results</code>
          </div>
          <div>
            <b>Reports</b>
            <span className="doc-command-stack">
              <code>metabench report merge results --out results/report</code>
              <code>metabench report view results/report</code>
            </span>
          </div>
        </div>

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
                { field: "--all", need: "optional", defaultValue: "off", children: <>Run every selected harness against every selected benchmark.</> },
                { field: "--model <model>", need: "optional", defaultValue: "—", children: <>Model alias to pass to the adapter. Pin it for a comparable cost identity across harnesses.</> },
                { field: "--results-dir <path>", need: "optional", defaultValue: "results", children: <>Results output directory. Matrix reports are written to <code>&lt;results-dir&gt;/report</code>.</> },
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
                { field: "<paths...>", need: "required", defaultValue: "—", children: <>Paths to scan for <code>judge.json</code> files, or direct <code>report.json</code> files.</> },
                { field: "--out <dir>", need: "optional", defaultValue: ".", children: <>Output directory for <code>report.json</code>.</> },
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
                { field: "--type <type>", need: "required", defaultValue: "none", children: <>Base harness type: <code>claude-code</code>, <code>codex</code>, or <code>opencode</code>.</> },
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
              children: <>Install the bundled <code>create-custom-harness</code> authoring skill into a Claude Code skills directory.</>,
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
              field: "judge",
              need: "optional",
              defaultValue: "{ command: \"judge/run.sh\", sandbox: true }",
              children: <>Single grading step. The default runs <code>judge/run.sh</code>; custom commands are allowed.</>,
              fields: [
                { field: "command", need: "optional", defaultValue: "judge/run.sh", children: <>Command run from the benchmark directory in Room B. <code>{"{{workspace}}"}</code> expands to <code>/workspace</code>.</> },
                { field: "sandbox", need: "optional", defaultValue: "true", children: <>Adds <code>--network=none</code> to the judge container. Set false only if grading needs network.</> },
                { field: "timeout", need: "optional", defaultValue: "1800", children: <>Grading-stage timeout in seconds. Must be positive.</> },
              ],
            },
            {
              field: "docker",
              need: "optional",
              defaultValue: "omitted",
              children: <>Docker build and run overrides. When omitted, the benchmark's <code>Dockerfile</code> is used as-is.</>,
              fields: [
                { field: "dockerfile", need: "optional", defaultValue: "Dockerfile", children: <>Benchmark Dockerfile path relative to the benchmark directory.</> },
                { field: "image", need: "optional", defaultValue: "derived tag", children: <>Explicit image tag. If omitted, Metabench derives one from the benchmark slug.</> },
                { field: "build_args", need: "optional", defaultValue: "omitted", children: <>String build args passed to <code>docker build</code>.</> },
                { field: "run_args", need: "optional", defaultValue: "[]", children: <>Extra <code>docker run</code> flags, such as CPU or memory limits.</> },
                { field: "mounts", need: "optional", defaultValue: "[]", children: <>Extra mounts with <code>host</code>, <code>container</code>, and optional <code>readonly</code>.</> },
                { field: "target", need: "optional", defaultValue: "omitted", children: <>Multi-stage Dockerfile target to build for both agent and judge roles.</> },
              ],
            },
            {
              field: "network",
              need: "optional",
              defaultValue: "{ mode: \"open\" }",
              children: <>Agent-phase network policy.</>,
              fields: [
                { field: "mode", need: "optional", defaultValue: "open", children: <><code>open</code> allows egress, <code>model-apis</code> allows model/auth hosts plus <code>allow</code>, and <code>none</code> allows no egress except explicit <code>allow</code>.</> },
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
  "model": "gpt-5.5",
  "allowHosts": ["api.openai.com", "chatgpt.com", "auth.openai.com"],
  "version": "0.142.5"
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
              children: <><code>claude-code</code>, <code>codex</code>, <code>opencode</code>, or <code>custom</code>.</>,
            },
            {
              field: "model",
              need: "optional",
              defaultValue: "adapter default",
              children: <>Default model passed to the adapter. <code>metabench run --model</code> overrides it for one run.</>,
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
              defaultValue: "locked built-in CLI pin",
              children: <>CLI version installed into the composed agent image and recorded in provenance. Env overrides can still win for built-in CLI harnesses.</>,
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
              need: "custom only",
              defaultValue: "[]",
              children: <>Environment variable names forwarded as secrets into the container.</>,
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
              children: <>Named Claude Code or Codex stdio or remote MCP server definitions.</>,
            },
            {
              field: "config",
              need: "optional",
              defaultValue: "{}",
              children: <>Codex TOML overrides or an arbitrary opencode config object.</>,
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

        <h3>Examples</h3>
        <p>Each <code>type</code> uses the shared fields plus its own settings.</p>

        <h4>Claude Code</h4>
        <p>Built-in CLI with a pinned model, version, and extra CLI args.</p>
        <CodeBlock>{`{
  "name": "claude-code",
  "type": "claude-code",
  "model": "claude-opus-4-8",
  "allowHosts": ["api.anthropic.com", "platform.claude.com", "claude.ai"],
  "version": "2.1.197",
  "extraArgs": ["--effort", "max"]
}`}</CodeBlock>

        <h4>Claude Code with a plugin</h4>
        <p>Add a marketplace source, then install a plugin from it.</p>
        <CodeBlock>{`{
  "name": "claude-code-omc",
  "type": "claude-code",
  "model": "claude-opus-4-8",
  "version": "2.1.197",
  "marketplaces": ["https://github.com/Yeachan-Heo/oh-my-claudecode.git#v4.15.1"],
  "plugins": ["oh-my-claudecode@omc"]
}`}</CodeBlock>

        <h4>opencode</h4>
        <p>The top-level <code>model</code> is passed as opencode's <code>-m</code> in <code>provider/model</code> form; <code>agent</code> sets the default opencode agent. For anything else, pass an <code>opencode.json</code> object as <code>config</code>.</p>
        <CodeBlock>{`{
  "name": "opencode",
  "type": "opencode",
  "model": "openai/gpt-5",
  "agent": "build"
}`}</CodeBlock>

        <h4>Custom</h4>
        <p>A self-contained bundle that ships its own <code>Dockerfile</code> and invocation <code>command</code>. <code>{"{{PROMPT}}"}</code> is replaced with the prompt; <code>authEnv</code> names the secrets forwarded into the container.</p>
        <CodeBlock>{`{
  "name": "cursor",
  "type": "custom",
  "model": "gpt-5.5",
  "version": "2026.07.01",
  "dockerfile": "Dockerfile",
  "command": ["cursor-agent", "--print", "--model", "gpt-5.5", "{{PROMPT}}"],
  "authEnv": ["CURSOR_API_KEY"],
  "allowHosts": ["api.cursor.com"]
}`}</CodeBlock>
        <p>
          To report tokens/USD, have the command write the{" "}
          <a href={hrefTo("run-json")}>usage report</a> to <code>$METABENCH_RUN_REPORT</code>;
          without it, cost is wall-clock only (measured by Metabench outside the harness).
        </p>
      </section>
      )}

      {page === "run-json" && (
      <section id="run-json" className="doc-section">
        <h2>run.json</h2>
        <p>
          How a harness reports the tokens and dollars it spent, per model. Built-in harnesses
          (<code>claude-code</code>, <code>codex</code>, <code>opencode</code>) report usage through
          their CLI's own machine-readable output stream. A <strong>custom</strong> harness has no
          standard stream, so it reports usage by writing this JSON to the path in{" "}
          <code>$METABENCH_RUN_REPORT</code> before its <code>command</code> exits — typically from a
          wrapper script baked into the harness image that runs the CLI and then computes the counts
          from its logs.
        </p>
        <CodeBlock>{`{
  "models": [
    { "model": "gpt-5.5", "input_tokens": 1200, "output_tokens": 300,
      "cache_read_tokens": 0, "cache_creation_tokens": 0, "cost_usd": 0.05 },
    { "model": "gpt-5.4-mini", "input_tokens": 100, "output_tokens": 40, "cost_usd": 0.01 }
  ]
}`}</CodeBlock>
        <FieldTable
          rows={[
            {
              field: "models",
              need: "required",
              defaultValue: "none",
              children: <>One entry per model the harness invoked. At least one entry is required.</>,
              fields: [
                {
                  field: "model",
                  need: "required",
                  defaultValue: "none",
                  children: <>Model id the usage belongs to. Priced models get a read-time comparable <code>computed_cost_usd</code> in reports, like every built-in harness.</>,
                },
                {
                  field: "input_tokens",
                  need: "required",
                  defaultValue: "none",
                  children: <><strong>Non-cached</strong> input tokens. Cached reads go in <code>cache_read_tokens</code>.</>,
                },
                {
                  field: "output_tokens",
                  need: "required",
                  defaultValue: "none",
                  children: <>Output tokens, including any reasoning tokens the provider bills as output.</>,
                },
                {
                  field: "cache_read_tokens",
                  need: "optional",
                  defaultValue: "0",
                  children: <>Prompt-cache read tokens.</>,
                },
                {
                  field: "cache_creation_tokens",
                  need: "optional",
                  defaultValue: "0",
                  children: <>Prompt-cache write tokens.</>,
                },
                {
                  field: "cost_usd",
                  need: "optional",
                  defaultValue: "omitted",
                  children: <>Dollar cost for this model, when the CLI reports one. The run's total cost is the sum of these.</>,
                },
              ],
            },
          ]}
        />
        <p>
          There is <strong>no timing field</strong>: wall-clock time is measured by Metabench itself,
          outside the harness, around the whole agent run — a harness cannot report its own clock.
        </p>
        <p>
          Metabench validates the file after the run, records the counts with{" "}
          <code>usage_source: "run_report"</code> (it is written inside the agent container,
          a weaker trust level than a CLI's own stream), and removes it from the workspace so it
          never reaches the workspace diff or grading. A malformed file does not fail the run — it
          is logged, recorded as <code>run_report_error</code> on the repeat's{" "}
          <code>run_cost</code> (and thus in the <code>run.json</code> artifact), and cost falls
          back to wall-clock only.
        </p>
        <h4>The per-repeat artifact</h4>
        <p>
          Whatever the harness type, Metabench writes <code>run.json</code> — the{" "}
          <strong>harness-run</strong> cost record — into the repeat directory{" "}
          <em>right after the agent run, before grading</em>, so the spend is on disk even if a
          judge stage later fails; it is rewritten with the final <code>exit_reason</code> when
          grading completes and registered as <code>artifacts.run</code>. It holds the normalized
          usage extracted from the container that ran the harness: flat totals, the per-model
          breakdown when the harness attributed one, the Metabench-measured wall clock, and the
          trust tag.
        </p>
        <p>
          The <strong>judge-run</strong> record is <code>judge.json</code>. Report collection joins
          the two per repeat: usage fields come from <code>run.json</code>, while{" "}
          <code>exit_reason</code> and correctness come from <code>judge.json</code> — the merge
          operation carries the joined repeats into <code>report.json</code>. An infra-errored
          repeat whose agent ran still recovers its real spend from <code>run.json</code> instead
          of reporting zeros.
        </p>
        <CodeBlock>{`{
  "wall_clock_seconds": 41.2,
  "adapter_reported_wall_clock_seconds": 40.9,
  "tokens_in": 1300,
  "tokens_out": 340,
  "cache_read_tokens": 0,
  "cache_creation_tokens": 0,
  "cost_usd": 0.06,
  "models": [
    { "model": "gpt-5.5", "tokens_in": 1200, "tokens_out": 300,
      "cache_read_tokens": 0, "cache_creation_tokens": 0, "cost_usd": 0.05 },
    { "model": "gpt-5.4-mini", "tokens_in": 100, "tokens_out": 40,
      "cache_read_tokens": 0, "cache_creation_tokens": 0, "cost_usd": 0.01 }
  ],
  "usage_source": "run_report",
  "exit_reason": "success"
}`}</CodeBlock>
        <p>
          <code>wall_clock_seconds</code> is authoritative and measured by the orchestrator around
          the agent run; the harness-reported figure is kept alongside as{" "}
          <code>adapter_reported_wall_clock_seconds</code> for cross-checking only. Cross-harness
          comparable cost is not persisted — reports derive it at read time from the raw tokens ×
          the versioned price table.
        </p>
      </section>
      )}

      {page === "result-json" && (
      <section id="result-json" className="doc-section">
        <h2>result.json</h2>
        <p>
          The judge writes this JSON shape to <code>$METABENCH_OUT</code>. Metabench reads it as the
          benchmark result for the repeat.
        </p>
        <CodeBlock>{`{
  "completion": 0.775,
  "score": 77.5,
  "score_label": "geometry",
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
              field: "score_label",
              need: "optional",
              defaultValue: "omitted",
              children: <>Human-readable label for <code>score</code>, such as <code>geometry</code> or <code>quality</code>.</>,
            },
            {
              field: "duration",
              need: "optional",
              defaultValue: "0",
              children: <>Judge-measured duration for the checks, in seconds.</>,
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
          <code>judge.json</code> objects — no summaries, no cost, no charts. While collecting, the
          merge joins each <code>judge.json</code> (the judge-run record) with its sibling{" "}
          <code>run.json</code> (the harness-run cost record): usage fields from the harness
          record, <code>exit_reason</code> from the judge record. The viewer aggregates the joined
          repeats, prices cost from the raw tokens, and builds the cost-vs-completion and
          cost-vs-score charts when you open it.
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
              children: <>The raw per-repeat <code>judge.json</code> objects (each a <code>metabench/result/v1</code>, already joined with its sibling <code>run.json</code>), deduped. Every derived view — per-benchmark aggregates, cross-harness cost, and chart points — is computed from these at read time, so nothing derived is persisted here.</>,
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
          <li>Invalid <code>result.json</code> from the judge is an infra error. Failed answers belong in the JSON, not the exit code.</li>
          <li>Mixed benchmark content, network policy, or model identity makes report rows less comparable.</li>
        </ul>
      </section>
    </DocsShell>
  );
}

function App() {
  if (page === "tutorials") return <TutorialsIndexPage />;
  if (
    page === "tutorial-compare" ||
    page === "tutorial-benchmark" ||
    page === "tutorial-judge" ||
    page === "tutorial-harness"
  ) {
    return <TutorialPage />;
  }
  if (page === "overview") return <OverviewPage />;
  if (page === "prerequisites") return <PrerequisitesPage />;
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
