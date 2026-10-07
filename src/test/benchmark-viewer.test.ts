import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createContext, Script } from "node:vm";
import { buildBenchmarkViewer, planViewerAssetResponse } from "../benchmarks/viewer.js";

class ViewerNode {
  readonly children: ViewerNode[] = [];
  className = "";
  href?: string;
  rel?: string;
  target?: string;
  textContent = "";

  constructor(readonly tagName: string) {}

  append(...children: ViewerNode[]): void {
    this.children.push(...children);
  }

  prepend(...children: ViewerNode[]): void {
    this.children.unshift(...children);
  }

  replaceChildren(): void {
    this.children.length = 0;
    this.textContent = "";
  }
}

function runMarkdownRenderer(html: string, markdown: string): ViewerNode {
  const start = html.indexOf("function node(");
  const end = html.indexOf("function rowsFor(");
  assert.ok(start >= 0 && end > start);
  const root = new ViewerNode("DIV");
  const document = {
    createElement: (tag: string) => new ViewerNode(tag.toUpperCase()),
    createTextNode: (text: string) => Object.assign(new ViewerNode("#text"), { textContent: text }),
  };
  const context = createContext({ document, location: { href: "http://127.0.0.1/" }, markdown, root, URL });
  new Script(`${html.slice(start, end)}\nrenderMarkdown(root,markdown);`).runInContext(context);
  return root;
}

function nodes(root: ViewerNode, tagName: string): ViewerNode[] {
  return [
    ...(root.tagName === tagName ? [root] : []),
    ...root.children.flatMap((child) => nodes(child, tagName)),
  ];
}

test("benchmark viewer renders safe interactive details and maps image assets", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-viewer-"));
  const dir = join(root, "suite", "task");
  const title = "Viewer </script><script>alert('no')</script>";
  try {
    await mkdir(join(dir, "workspace"), { recursive: true });
    await mkdir(join(dir, ".omc"), { recursive: true });
    await writeFile(
      join(dir, "benchmark.json"),
      JSON.stringify({
        id: "task",
        title,
        language: "typescript",
        workspace: {
          type: "git",
          source: "https://alice:password@example.com/repo.git?access_token=secret-token",
          history: "strip",
        },
        output: { files: ["answer.ts"] },
        docker: { build_args: { API_TOKEN: "build-secret" } },
      }),
      "utf8",
    );
    await writeFile(
      join(dir, "prompt.md"),
      [
        "# Runtime prompt",
        "",
        "**Bold** and [safe](https://example.com) and [bad](javascript:alert(1)).",
        "",
        "- [x] done",
        "",
        "| A | B |",
        "|---|---|",
        "| 1 | 2 |",
        "",
        "<script>alert('markdown-xss')</script>",
        "",
      ].join("\n"),
      "utf8",
    );
    await writeFile(join(dir, "workspace", "answer.ts"), "export const answer = 42;\n", "utf8");
    for (let index = 0; index < 5; index += 1) {
      await writeFile(join(dir, "workspace", `large-${index}.txt`), Buffer.alloc(900 * 1024, 97));
    }
    const manyDir = join(dir, "workspace", "many");
    await mkdir(manyDir);
    for (let start = 0; start < 1001; start += 100) {
      await Promise.all(
        Array.from({ length: Math.min(100, 1001 - start) }, (_, offset) =>
          writeFile(join(manyDir, `${start + offset}.txt`), ""),
        ),
      );
    }
    await writeFile(join(dir, "preview.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    await writeFile(join(dir, ".omc", "secret.json"), "{\"secret\":\"do not embed\"}", "utf8");

    const viewer = await buildBenchmarkViewer([
      {
        suite: "suite",
        task: "task; touch /tmp/pwned",
        root,
        manifestPath: join(dir, "benchmark.json"),
      },
    ]);

    assert.match(viewer.html, /^<!doctype html>/);
    assert.match(viewer.html, /--signal:#cdf24a/);
    assert.match(viewer.html, /id="modal"/);
    assert.match(viewer.html, /id="file-markdown"/);
    assert.match(viewer.html, /function renderMarkdown/);
    assert.match(viewer.html, /renderMarkdown\(markdown,file\.content\)/);
    assert.match(viewer.html, /function safeLink\(raw\).*https\?:.*mailto:/);
    assert.match(viewer.html, /link\.target='_blank';link\.rel='noopener noreferrer'/);
    assert.doesNotMatch(viewer.html, /innerHTML/);
    assert.match(viewer.html, /suite\/task; touch \/tmp\/pwned/);
    assert.match(viewer.html, /Runtime prompt/);
    assert.match(viewer.html, /\\u003cscript>alert\('markdown-xss'\)\\u003c\/script>/);
    assert.match(viewer.html, /export const answer = 42/);
    assert.doesNotMatch(viewer.html, /metabench run --harness codex --benchmark .*touch \/tmp\/pwned/);
    assert.match(viewer.html, /rename suite\/task to portable slug characters to enable copying/);
    assert.ok(!viewer.html.includes(title), "inline benchmark JSON must escape closing script tags");
    assert.match(viewer.html, /Viewer \\u003c\/script>/);
    assert.doesNotMatch(viewer.html, /do not embed/);
    assert.doesNotMatch(viewer.html, /alice:password|access_token|secret-token|build-secret/);
    assert.match(viewer.html, /https:\/\/example\.com\/repo\.git/);
    assert.match(viewer.html, /\[REDACTED\]/);
    assert.match(viewer.html, /viewer text preview budget of 4 MiB reached/);
    assert.match(viewer.html, /file listing limit reached/);
    assert.equal(viewer.assets.size, 1);
    assert.equal(viewer.assets.get("/asset/0")?.path, join(dir, "preview.png"));

    const rendered = runMarkdownRenderer(
      viewer.html,
      "# Heading\n\n**Bold** [safe](https://example.com) [bad](javascript:alert(1))\n\n<script>bad</script>",
    );
    assert.equal(nodes(rendered, "H1").length, 1);
    assert.equal(nodes(rendered, "STRONG").length, 1);
    assert.equal(nodes(rendered, "SCRIPT").length, 0);
    assert.deepEqual(
      nodes(rendered, "A").map(({ href, target, rel }) => ({ href, target, rel })),
      [{ href: "https://example.com/", target: "_blank", rel: "noopener noreferrer" }],
    );

    const deeplyQuoted = runMarkdownRenderer(viewer.html, ">".repeat(5_000) + " deep");
    assert.ok(deeplyQuoted.children.length > 0, "deep blockquotes must not overflow the call stack");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("benchmark viewer serves PDFs as preview assets instead of embedding them", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-viewer-pdf-"));
  const dir = join(root, "suite", "task");
  const pdf = Buffer.from("%PDF-1.1\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n");
  try {
    await mkdir(join(dir, "workspace", "instructions"), { recursive: true });
    await writeFile(
      join(dir, "benchmark.json"),
      JSON.stringify({ id: "task", title: "PDF task", output: { files: ["model.ldr"] } }),
      "utf8",
    );
    await writeFile(join(dir, "workspace", "instructions", "book.pdf"), pdf);
    const viewer = await buildBenchmarkViewer([
      { suite: "suite", task: "task", root, manifestPath: join(dir, "benchmark.json") },
    ]);
    const asset = [...viewer.assets.entries()].find(([, value]) => value.mediaType === "application/pdf");
    assert.ok(asset, "a PDF must be a streamed preview asset");
    assert.equal(asset[1].path, join(dir, "workspace", "instructions", "book.pdf"));
    assert.match(viewer.html, new RegExp(asset[0].replaceAll("/", "\\/")));
    assert.match(viewer.html, /id="file-pdf"/);
    assert.match(viewer.html, /\.fpdf\{position:relative;flex:1/);
    assert.match(viewer.html, /\.fimage\[hidden\],\.fpdf\[hidden\],\.fnote\[hidden\]\{display:none !important\}/);
    assert.doesNotMatch(viewer.html, /\.fpdf\{height:70vh/);
    assert.match(viewer.html, /scrollbar-width:thin/);
    assert.match(viewer.html, /scrollbar-color:rgba\(183,187,192,\.45\) transparent/);
    assert.match(viewer.html, /language\(file\.path\)==='pdf'/);
    assert.doesNotMatch(viewer.html, /%PDF-1\.1/);

    const size = pdf.length;
    const full = planViewerAssetResponse({ size, mediaType: "application/pdf" });
    assert.equal(full.status, 200);
    assert.equal(full.headers["content-length"], size);
    assert.equal(full.headers["accept-ranges"], "bytes");
    assert.equal(full.headers["content-disposition"], "inline");
    const head = planViewerAssetResponse({ range: "bytes=0-7", size, mediaType: "application/pdf" });
    assert.equal(head.status, 206);
    assert.equal(head.start, 0);
    assert.equal(head.end, 7);
    assert.equal(head.headers["content-range"], `bytes 0-7/${size}`);
    const tail = planViewerAssetResponse({ range: "bytes=-5", size, mediaType: "application/pdf" });
    assert.equal(tail.status, 206);
    assert.equal(tail.start, size - 5);
    assert.equal(tail.end, size - 1);
    const openEnded = planViewerAssetResponse({ range: `bytes=${size - 4}-`, size, mediaType: "application/pdf" });
    assert.equal(openEnded.status, 206);
    assert.equal(openEnded.headers["content-length"], 4);
    const multi = planViewerAssetResponse({ range: "bytes=0-1,2-3", size, mediaType: "application/pdf" });
    assert.equal(multi.status, 200);
    const missing = planViewerAssetResponse({ range: "bytes=999-1000", size, mediaType: "application/pdf" });
    assert.equal(missing.status, 416);
    assert.equal(missing.headers["content-range"], `bytes */${size}`);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
