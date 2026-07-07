import { useMemo, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { CheckIcon, CopyIcon } from "./DetailModalParts";

export interface BrowserFile {
  path: string;
  content: string | null;
  held?: boolean;
  mediaType?: string;
  previewUrl?: string;
}

interface Row {
  type: "dir" | "file";
  name: string;
  depth: number;
  path: string;
  viewable?: boolean;
  held?: boolean;
  role?: string;
}

function roleFor(p: string, isDir: boolean): string | undefined {
  if (isDir) {
    return {
      workspace: "agent input",
      judge: "judge",
      tests: "legacy judge",
      reference: "legacy answer",
      home: "runtime home",
      ".codex": "CODEX_HOME",
      ".claude": "resources",
      ".omx": "OMX state",
      agents: "agents",
      commands: "commands",
      prompts: "prompts",
      skills: "skills",
      "oh-my-codex": "skill",
    }[p];
  }
  return {
    "harness.json": "profile",
    "benchmark.json": "manifest",
    "AGENTS.md": "global instructions",
    "CLAUDE.md": "claude instructions",
    "config.toml": "codex config",
    "settings.json": "claude settings",
    "SKILL.md": "skill",
    "prompt.md": "task",
    Dockerfile: "image",
  }[p];
}

function buildRows(files: BrowserFile[]): Row[] {
  const rows: Row[] = [];
  const seen = new Set<string>();
  for (const f of files) {
    const segs = f.path.split("/");
    for (let i = 0; i < segs.length - 1; i++) {
      const dirPath = segs.slice(0, i + 1).join("/");
      if (!seen.has(dirPath)) {
        seen.add(dirPath);
        rows.push({ type: "dir", name: segs[i], depth: i, path: dirPath, role: roleFor(segs[i], true) });
      }
    }
    rows.push({
      type: "file",
      name: segs[segs.length - 1],
      depth: segs.length - 1,
      path: f.path,
      viewable: canPreview(f),
      held: f.held,
      role: roleFor(segs[segs.length - 1], false),
    });
  }
  return rows;
}

function isImage(f: BrowserFile): boolean {
  return f.mediaType?.startsWith("image/") === true && Boolean(f.previewUrl);
}

function canPreview(f: BrowserFile): boolean {
  return f.content != null || isImage(f);
}

function langOf(p: string): string {
  if (/\.(png|jpe?g|webp|gif)$/i.test(p)) return "image";
  if (p.endsWith(".md")) return "markdown";
  if (p.endsWith(".json") || p.endsWith(".resolved")) return "json";
  if (p.endsWith(".js") || p.endsWith(".cjs")) return "javascript";
  if (p.endsWith(".sh")) return "shell";
  if (p.endsWith(".py")) return "python";
  if (p.endsWith(".swift")) return "swift";
  if (p.endsWith(".cpp") || p.endsWith(".h") || p.endsWith(".hpp") || p.endsWith(".c")) return "c++";
  if (p === "Dockerfile") return "dockerfile";
  return "text";
}

export function FileBrowser({ files }: { files: BrowserFile[] }) {
  const rows = useMemo(() => buildRows(files), [files]);
  const defaultPath =
    files.find((f) => f.path === "harness.json")?.path ??
    files.find((f) => f.path === "benchmark.json")?.path ??
    files.find((f) => f.content != null)?.path ??
    files.find((f) => isImage(f))?.path ??
    files[0]?.path;
  const [selected, setSelected] = useState<string | undefined>(defaultPath);

  const current = files.find((f) => f.path === selected) ?? files.find((f) => f.path === defaultPath);
  const [copied, setCopied] = useState(false);

  if (files.length === 0) return null;

  return (
    <div className="fbrowser">
      <div className="ftree" role="tree" aria-label="file browser">
        {rows.map((r) =>
          r.type === "dir" ? (
            <div key={"d:" + r.path} className="frow dir" style={{ paddingLeft: 6 + r.depth * 14 }}>
              <span className="ficon">▸</span>
              <span className="fn">{r.name}/</span>
              {r.role && <span className="frole">{r.role}</span>}
            </div>
          ) : (
            <div
              key={"f:" + r.path}
              className={
                "frow file" +
                (r.viewable ? " viewable" : "") +
                (r.held ? " held" : "") +
                (r.path === selected ? " sel" : "")
              }
              style={{ paddingLeft: 6 + r.depth * 14 }}
              role={r.viewable ? "button" : undefined}
              tabIndex={r.viewable ? 0 : undefined}
              onClick={() => r.viewable && setSelected(r.path)}
              onKeyDown={(e) => {
                if (r.viewable && (e.key === "Enter" || e.key === " ")) {
                  e.preventDefault();
                  setSelected(r.path);
                }
              }}
            >
              <span className="ficon">{r.held ? "🔒" : "·"}</span>
              <span className="fn">{r.name}</span>
              {r.role && <span className="frole">{r.role}</span>}
            </div>
          ),
        )}
      </div>

      <div className="fview">
        {current && (
          <>
            <div className="fhead">
              <span>
                {current.path}
                <span className="flang"> · {langOf(current.path)}</span>
              </span>
              {current.content != null && !current.path.endsWith(".md") && (
                <button
                  className={"copy" + (copied ? " copied" : "")}
                  type="button"
                  aria-label={copied ? "Copied" : "Copy"}
                  title={copied ? "Copied" : "Copy"}
                  onClick={() => {
                    navigator.clipboard?.writeText(current.content ?? "").then(() => {
                      setCopied(true);
                      setTimeout(() => setCopied(false), 1200);
                    });
                  }}
                >
                  {copied ? <CheckIcon /> : <CopyIcon />}
                </button>
              )}
            </div>
            {isImage(current) ? (
              <div className="fimage">
                <img src={current.previewUrl} alt={current.path} />
              </div>
            ) : current.content == null ? (
              <div className="fnote">
                {current.held
                  ? "🔒 held-back answer — the reference is never given to the agent. Listed here for structure only."
                  : current.mediaType?.startsWith("image/")
                    ? "image file is too large to inline."
                    : "binary or large file — not shown."}
              </div>
            ) : current.path.endsWith(".md") ? (
              <div className="md fmd">
                <ReactMarkdown remarkPlugins={[remarkGfm]}>{current.content}</ReactMarkdown>
              </div>
            ) : (
              <pre className="fcode">
                <code>{current.content}</code>
              </pre>
            )}
          </>
        )}
      </div>
    </div>
  );
}
