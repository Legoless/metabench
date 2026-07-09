import { StrictMode, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";
import "./docs.css";

type ReferenceSlug =
  | "commands"
  | "benchmark-json"
  | "harness-json"
  | "result-json"
  | "report-json";
type TutorialSlug =
  | "tutorial-compare"
  | "tutorial-benchmark"
  | "tutorial-judge"
  | "tutorial-harness";
type Page = "overview" | "prerequisites" | "tutorials" | "troubleshooting" | "reference" | ReferenceSlug | TutorialSlug;

// Each reference topic is its own page under /docs/reference/<slug>/.
const REFERENCE_TOPICS: Array<{ slug: ReferenceSlug; label: string; description: string }> = [
  { slug: "commands", label: "Commands", description: "CLI groups and common invocations." },
  { slug: "benchmark-json", label: "benchmark.json", description: "Benchmark manifest fields and defaults." },
  { slug: "harness-json", label: "harness.json", description: "Harness profile fields for built-in and custom adapters." },
  { slug: "result-json", label: "result.json", description: "Judge output written to METABENCH_OUT for one repeat." },
  { slug: "report-json", label: "report.json", description: "Merged report consumed by the viewer and chart renderer." },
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
  tutorials: "tutorials",
  troubleshooting: "troubleshooting",
  "tutorial-compare": "tutorials/compare",
  "tutorial-benchmark": "tutorials/benchmark",
  "tutorial-judge": "tutorials/judge",
  "tutorial-harness": "tutorials/harness",
  reference: "reference",
  commands: "reference/commands",
  "benchmark-json": "reference/benchmark-json",
  "harness-json": "reference/harness-json",
  "result-json": "reference/result-json",
  "report-json": "reference/report-json",
};

const page = readPage();

interface FieldRow {
  field: string;
  need: string;
  defaultValue: string;
  children: ReactNode;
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
          </div>
          <div className="doc-field-copy">
            <b>Default: {row.defaultValue}</b>
            <p>{row.children}</p>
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
  "schema": "metabench/benchmark/v1",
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
          copied config, skills, plugins, or extra CLI args.
        </p>
        <CodeBlock>{`metabench harness create codex-local --type codex --from-local ~/.codex --model gpt-5.5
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

function ReferencePage() {
  return (
    <DocsShell>
      <PageIntro kicker="reference" title={referenceLabel()} />

      {page === "commands" && (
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
                { field: "<paths...>", need: "required", defaultValue: "—", children: <>Paths to scan for <code>result.json</code> files, or direct <code>report.json</code> files.</> },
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
              usage: "metabench harness create [name]",
              children: <>Create a harness profile. Custom harnesses are hand-authored bundles, not scaffolded here.</>,
              rows: [
                { field: "[name]", need: "optional", defaultValue: "—", children: <>Harness profile name.</> },
                { field: "--type <type>", need: "optional", defaultValue: "—", children: <>Base harness type: <code>claude-code</code>, <code>codex</code>, or <code>opencode</code>.</> },
                { field: "--from-local [path]", need: "optional", defaultValue: "—", children: <>Copy a local <code>.claude</code>/<code>.codex</code>/<code>opencode</code> config folder into the profile.</> },
                { field: "--from-dir [path]", need: "optional", defaultValue: "—", children: <>Alias for <code>--from-local</code>.</> },
                { field: "--model <model>", need: "optional", defaultValue: "—", children: <>Default model for the profile.</> },
                { field: "--skill <path>", need: "optional", defaultValue: "—", children: <>Add a <code>SKILL.md</code> directory to the profile. Repeatable.</> },
                { field: "--plugin <selector>", need: "optional", defaultValue: "—", children: <>Add a plugin selector/module to the profile. Repeatable.</> },
                { field: "--marketplace <source>", need: "optional", defaultValue: "—", children: <>Add a plugin marketplace source. Repeatable.</> },
                { field: "--config <json-or-path>", need: "optional", defaultValue: "—", children: <>Adapter config JSON object or path.</> },
                { field: "--agent <name>", need: "optional", defaultValue: "—", children: <>Default opencode agent.</> },
                { field: "--extra-arg <arg>", need: "optional", defaultValue: "—", children: <>Extra CLI arg to pass to the harness. Repeatable.</> },
                { field: "--claude-md <path>", need: "optional", defaultValue: "—", children: <>Copy a <code>CLAUDE.md</code> file into the profile.</> },
                { field: "--agents-md <path>", need: "optional", defaultValue: "—", children: <>Copy an <code>AGENTS.md</code> file into the profile.</> },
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
      )}

      {page === "benchmark-json" && (
      <section id="benchmark-json" className="doc-section">
        <h2>benchmark.json</h2>
        <p>
          A benchmark manifest defines one task. It names the prompt, starting workspace, expected outputs,
          judge command, Docker image, and agent network policy.
        </p>
        <CodeBlock>{`{
  "schema": "metabench/benchmark/v1",
  "suite": "examples",
  "id": "sha256-node",
  "title": "Iterated SHA-256 - Node.js",
  "language": "javascript",
  "output": { "files": ["build.sh"] }
}`}</CodeBlock>
        <FieldTable
          rows={[
            {
              field: "schema",
              need: "optional",
              defaultValue: "metabench/benchmark/v1",
              children: <>Defaults to <code>metabench/benchmark/v1</code>; must be that value when set.</>,
            },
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
            },
            {
              field: "output",
              need: "required",
              defaultValue: "none",
              children: <>Declares what crosses from the agent run into grading. Use <code>files</code> for the strongest boundary; use <code>includeWorkspace</code> only for multi-file outputs.</>,
            },
            {
              field: "judge",
              need: "optional",
              defaultValue: "{ command: \"judge/run.sh\", sandbox: true }",
              children: <>Single grading step. The default runs <code>judge/run.sh</code>; custom commands are allowed.</>,
            },
          ]}
        />

        <h3>Runtime fields</h3>
        <p>These blocks tune workspace source, grading isolation, Docker, network access, timeouts, and budgets.</p>
        <h3>workspace</h3>
        <FieldTable
          rows={[
            {
              field: "type",
              need: "optional",
              defaultValue: "filesystem",
              children: <><code>filesystem</code> reads a local directory; <code>git</code> clones a repository.</>,
            },
            {
              field: "path",
              need: "optional",
              defaultValue: "workspace",
              children: <>Filesystem workspace directory relative to <code>benchmark.json</code>.</>,
            },
            {
              field: "source",
              need: "required for git",
              defaultValue: "none",
              children: <>Git URL, scp-like ref, absolute path, or benchmark-relative local path.</>,
            },
            {
              field: "ref",
              need: "optional",
              defaultValue: "source default HEAD",
              children: <>Branch, tag, or commit. Pin this for reproducible benchmarks.</>,
            },
            {
              field: "history",
              need: "optional",
              defaultValue: "strip",
              children: <><code>strip</code> removes <code>.git</code>; <code>squash</code> keeps a fresh one-commit repo; <code>keep</code> preserves full history and weakens anti-cheat.</>,
            },
          ]}
        />

        <h3>output</h3>
        <FieldTable
          rows={[
            {
              field: "files",
              need: "optional",
              defaultValue: "[]",
              children: <>Relative file paths copied into Room B. Required unless <code>includeWorkspace</code> is true.</>,
            },
            {
              field: "includeWorkspace",
              need: "optional",
              defaultValue: "false",
              children: <>Copies the full post-run workspace into grading. Useful for broad changes; weaker than listing exact output files.</>,
            },
          ]}
        />

        <h3>judge</h3>
        <FieldTable
          rows={[
            {
              field: "command",
              need: "optional",
              defaultValue: "judge/run.sh",
              children: <>Command run from the benchmark directory in Room B. <code>{"{{workspace}}"}</code> expands to <code>/workspace</code>.</>,
            },
            {
              field: "sandbox",
              need: "optional",
              defaultValue: "true",
              children: <>Adds <code>--network=none</code> to the judge container. Set false only if grading needs network.</>,
            },
          ]}
        />

        <h3>docker</h3>
        <FieldTable
          rows={[
            {
              field: "dockerfile",
              need: "optional",
              defaultValue: "Dockerfile",
              children: <>Benchmark Dockerfile path relative to the benchmark directory.</>,
            },
            {
              field: "image",
              need: "optional",
              defaultValue: "derived tag",
              children: <>Explicit image tag. If omitted, Metabench derives one from the benchmark slug.</>,
            },
            {
              field: "build_args",
              need: "optional",
              defaultValue: "omitted",
              children: <>String build args passed to <code>docker build</code>.</>,
            },
            {
              field: "run_args",
              need: "optional",
              defaultValue: "[]",
              children: <>Extra <code>docker run</code> flags, such as CPU or memory limits.</>,
            },
            {
              field: "mounts",
              need: "optional",
              defaultValue: "[]",
              children: <>Extra mounts with <code>host</code>, <code>container</code>, and optional <code>readonly</code>.</>,
            },
            {
              field: "target",
              need: "optional",
              defaultValue: "omitted",
              children: <>Multi-stage Dockerfile target to build for both agent and judge roles.</>,
            },
          ]}
        />

        <h3>network, budgets, timeouts</h3>
        <FieldTable
          rows={[
            {
              field: "network.mode",
              need: "optional",
              defaultValue: "open",
              children: <><code>open</code> allows egress, <code>model-apis</code> allows model/auth hosts plus <code>allow</code>, and <code>none</code> allows no egress except explicit <code>allow</code>.</>,
            },
            {
              field: "network.allow / deny",
              need: "optional",
              defaultValue: "[] / []",
              children: <>Exact hosts or wildcard hosts. <code>deny</code> removes hosts after defaults and <code>allow</code> are combined.</>,
            },
            {
              field: "network.sandbox",
              need: "optional",
              defaultValue: "false",
              children: <>Legacy provenance flag for agent filesystem isolation. Real harnesses are containerized regardless.</>,
            },
            {
              field: "budgets",
              need: "optional",
              defaultValue: "{}",
              children: <>Agent-run limits: <code>wall_clock_seconds</code>, <code>tokens_in</code>, <code>tokens_out</code>, and <code>cost_usd</code>.</>,
            },
            {
              field: "timeouts_seconds.judge",
              need: "optional",
              defaultValue: "1800",
              children: <>Judge-stage timeout in seconds. Values must be positive.</>,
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
  "schema": "metabench/harness/v1",
  "name": "codex",
  "type": "codex",
  "model": "gpt-5.5",
  "allowHosts": ["api.openai.com", "chatgpt.com", "auth.openai.com"],
  "version": "0.142.5"
}`}</CodeBlock>
        <FieldTable
          rows={[
            {
              field: "schema",
              need: "required",
              defaultValue: "none",
              children: <>Must be <code>metabench/harness/v1</code>.</>,
            },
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
              children: <>Model/auth hosts allowed when a benchmark uses <code>network.mode: "model-apis"</code>. Custom harnesses should also set <code>custom.allowHosts</code>.</>,
            },
            {
              field: "version",
              need: "optional",
              defaultValue: "locked built-in CLI pin",
              children: <>CLI version installed into the composed agent image and recorded in provenance. Env overrides can still win for built-in CLI harnesses.</>,
            },
            {
              field: "homeDir",
              need: "optional",
              defaultValue: "omitted",
              children: <>Profile-relative harness home copied into the isolated runtime home. Used as CLAUDE_CONFIG_DIR, CODEX_HOME, or opencode home.</>,
            },
            {
              field: "source",
              need: "optional",
              defaultValue: "omitted",
              children: <>Metadata written by <code>harness create --from-local</code>: <code>kind</code>, original <code>path</code>, and copied destination.</>,
            },
            {
              field: "instructions",
              need: "optional",
              defaultValue: "omitted",
              children: <>Profile-scoped instruction files: <code>claudeMd</code> and <code>agentsMd</code>.</>,
            },
            {
              field: "resources",
              need: "optional",
              defaultValue: "omitted",
              children: <>Alternative bundle layout for <code>homeDir</code> and instruction files. <code>resources.files</code> is accepted metadata.</>,
            },
          ]}
        />

        <h3>Extension fields</h3>
        <p>Each CLI family has its own nested block. Only set the block for the profile's <code>type</code>.</p>
        <h3>claude</h3>
        <FieldTable
          rows={[
            {
              field: "claude.plugins.marketplaces",
              need: "optional",
              defaultValue: "[]",
              children: <>Marketplace URLs, local paths, or GitHub selectors added before plugin install.</>,
            },
            {
              field: "claude.plugins.install",
              need: "optional",
              defaultValue: "[]",
              children: <>Plugin selectors installed at user scope in the isolated Claude config dir.</>,
            },
            {
              field: "claude.plugins.mcpServers",
              need: "optional",
              defaultValue: "[]",
              children: <>MCP server definitions with <code>name</code>; either stdio <code>command</code>/<code>args</code>/<code>env</code> or remote <code>transport</code>/<code>url</code>.</>,
            },
            {
              field: "claude.plugins.skills",
              need: "optional",
              defaultValue: "[]",
              children: <>Skill directories containing <code>SKILL.md</code>. <code>name</code> defaults to the source basename.</>,
            },
            {
              field: "claude.extraArgs",
              need: "optional",
              defaultValue: "[]",
              children: <>Extra argv appended to the Claude Code invocation.</>,
            },
          ]}
        />

        <h3>codex</h3>
        <FieldTable
          rows={[
            {
              field: "codex.extensions.marketplaces",
              need: "optional",
              defaultValue: "[]",
              children: <>Plugin marketplaces: local path, <code>owner/repo[@ref]</code>, or git URL.</>,
            },
            {
              field: "codex.extensions.plugins",
              need: "optional",
              defaultValue: "[]",
              children: <>Plugin selectors passed to <code>codex plugin add</code>.</>,
            },
            {
              field: "codex.extensions.mcpServers",
              need: "optional",
              defaultValue: "[]",
              children: <>MCP servers with <code>name</code>; either <code>url</code> plus optional <code>bearerTokenEnvVar</code>, or stdio <code>command</code>/<code>args</code>/<code>env</code>.</>,
            },
            {
              field: "codex.extensions.skills",
              need: "optional",
              defaultValue: "[]",
              children: <>Skill directories copied into the isolated CODEX_HOME.</>,
            },
            {
              field: "codex.extensions.config",
              need: "optional",
              defaultValue: "{}",
              children: <>Flat TOML override map passed as repeated <code>-c key=value</code> to <code>codex exec</code>.</>,
            },
            {
              field: "codex.extraArgs",
              need: "optional",
              defaultValue: "[]",
              children: <>Extra argv appended to the Codex invocation.</>,
            },
          ]}
        />

        <h3>opencode</h3>
        <FieldTable
          rows={[
            {
              field: "opencode.spec.config",
              need: "optional",
              defaultValue: "{}",
              children: <>Arbitrary opencode config object written to the isolated OPENCODE_CONFIG.</>,
            },
            {
              field: "opencode.spec.skills",
              need: "optional",
              defaultValue: "[]",
              children: <>Skill directories copied into the isolated opencode config home.</>,
            },
            {
              field: "opencode.spec.plugins",
              need: "optional",
              defaultValue: "[]",
              children: <>npm plugin modules installed with <code>opencode plugin</code>.</>,
            },
            {
              field: "opencode.spec.agent",
              need: "optional",
              defaultValue: "omitted",
              children: <>Default opencode agent passed as <code>--agent</code>.</>,
            },
            {
              field: "opencode.extraArgs",
              need: "optional",
              defaultValue: "[]",
              children: <>Extra argv appended to the opencode invocation.</>,
            },
          ]}
        />

        <h3>custom</h3>
        <FieldTable
          rows={[
            {
              field: "custom.command",
              need: "required",
              defaultValue: "none",
              children: <>Non-empty argv run in the agent container. The prompt is piped to stdin unless an argv token contains <code>{"{{PROMPT}}"}</code>.</>,
            },
            {
              field: "custom.dockerfile",
              need: "optional",
              defaultValue: "Dockerfile",
              children: <>Bundle-relative Dockerfile. It must declare <code>ARG BASE_IMAGE</code> and finish from <code>{"${BASE_IMAGE}"}</code>.</>,
            },
            {
              field: "custom.authEnv",
              need: "optional",
              defaultValue: "[]",
              children: <>Environment variable names forwarded as secrets into the container.</>,
            },
            {
              field: "custom.allowHosts",
              need: "optional",
              defaultValue: "[]",
              children: <>Model/API hosts for restricted network modes. Without these, a custom harness has no default egress.</>,
            },
          ]}
        />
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
          <code>metabench report merge</code> writes this aggregate file. The viewer reads it directly and
          uses the chart blocks for cost-vs-completion and cost-vs-score plots.
        </p>
        <CodeBlock>{`{
  "schema": "metabench/report/v1",
  "generated_at": "2026-07-08T12:00:00.000Z",
  "entries": [],
  "charts": {
    "cost_vs_completion": [],
    "cost_vs_score": []
  }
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
              field: "entries",
              need: "required",
              defaultValue: "[]",
              children: <>One row per benchmark/harness/model summary. Each entry includes <code>suite</code>, <code>task</code>, <code>harness</code>, <code>model</code>, <code>summary</code>, and <code>source</code>.</>,
            },
            {
              field: "entries[].summary",
              need: "required",
              defaultValue: "none",
              children: <>The saved <code>summary.json</code> object for that row, including correctness, cost, benchmark, harness, and execution metadata.</>,
            },
            {
              field: "charts.cost_vs_completion",
              need: "required",
              defaultValue: "[]",
              children: <>Chart points for every entry: <code>suite</code>, <code>task</code>, <code>harness</code>, <code>model</code>, <code>cost_usd</code>, <code>completion</code>, and <code>source</code>.</>,
            },
            {
              field: "charts.cost_vs_score",
              need: "required",
              defaultValue: "[]",
              children: <>Chart points only for entries whose benchmark emitted a deterministic <code>score</code>. Each point may include <code>score_label</code>.</>,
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
  if (page === "troubleshooting") return <TroubleshootingPage />;
  if (page === "reference") return <ReferenceIndexPage />;
  return <ReferencePage />;
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
