import { defineConfig, type Connect, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import fs from "node:fs";
import path from "node:path";

// ── live benchmark file tree ───────────────────────────────────────────────
// A virtual module that reads the real benchmark folders from disk and exposes
// each one's file list (+ content for the text/setup files). Re-reads on change,
// so the file browser on the page stays in sync with the repo.
const IGNORE = new Set([
  ".build", ".swiftpm", "node_modules", "target", "__pycache__", ".venv", ".bundle", ".git", "dist", ".DS_Store",
]);
const TEXT_EXT = new Set([
  ".json", ".md", ".sh", ".py", ".swift", ".cpp", ".cc", ".h", ".hpp", ".c", ".txt", ".resolved",
  ".yml", ".yaml", ".toml", ".cfg", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".go", ".rb",
  ".html", ".css",
]);
const TEXT_NAME = new Set(["Dockerfile", ".dockerignore", ".gitignore", "Makefile"]);
const MAX_BYTES = 200 * 1024;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const IMAGE_MIME = new Map([
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".webp", "image/webp"],
  [".gif", "image/gif"],
]);

interface BenchFile {
  path: string;
  content: string | null;
  held?: boolean;
  mediaType?: string;
  previewUrl?: string;
}

interface AssetImport {
  placeholder: string;
  varName: string;
  specifier: string;
}

function isText(name: string): boolean {
  return TEXT_EXT.has(path.extname(name).toLowerCase()) || TEXT_NAME.has(name);
}

function imageMime(name: string): string | undefined {
  return IMAGE_MIME.get(path.extname(name).toLowerCase());
}

function normalizeImportPath(p: string): string {
  return p.split(path.sep).join("/");
}

function addAssetImport(fullPath: string, assets: AssetImport[]): string {
  const index = assets.length;
  const placeholder = `__METABENCH_ASSET_${index}__`;
  assets.push({
    placeholder,
    varName: `__mbAsset${index}`,
    specifier: `/@fs/${normalizeImportPath(fullPath)}?url`,
  });
  return placeholder;
}

function moduleFromTree(tree: Record<string, BenchFile[]>, assets: AssetImport[]): string {
  let json = JSON.stringify(tree);
  for (const asset of assets) {
    json = json.replaceAll(JSON.stringify(asset.placeholder), asset.varName);
  }
  const imports = assets.map((asset) => `import ${asset.varName} from ${JSON.stringify(asset.specifier)};`).join("\n");
  return `${imports}\nexport default ${json}`;
}

function walk(dir: string, taskDir: string, acc: BenchFile[], assets: AssetImport[]) {
  const exposeReferenceFixtures = taskDir.split(path.sep).slice(-2).join("/") === "kingdomslashers/pathways";
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (IGNORE.has(ent.name)) continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      walk(full, taskDir, acc, assets);
      continue;
    }
    const rel = path.relative(taskDir, full).split(path.sep).join("/");
    const held = rel.startsWith("reference/") && !exposeReferenceFixtures; // legacy safety
    let content: string | null = null;
    let mediaType: string | undefined;
    let previewUrl: string | undefined;
    if (!held && isText(ent.name)) {
      try {
        if (fs.statSync(full).size <= MAX_BYTES) content = fs.readFileSync(full, "utf8");
      } catch {
        content = null;
      }
    } else if (!held) {
      mediaType = imageMime(ent.name);
      if (mediaType) {
        try {
          if (fs.statSync(full).size <= MAX_IMAGE_BYTES) {
            previewUrl = addAssetImport(full, assets);
          }
        } catch {
          previewUrl = undefined;
        }
      }
    }
    acc.push({ path: rel, content, held: held || undefined, mediaType, previewUrl });
  }
}

function buildTree(benchDir: string, assets: AssetImport[]): Record<string, BenchFile[]> {
  const out: Record<string, BenchFile[]> = {};
  if (!fs.existsSync(benchDir)) return out;
  for (const suite of fs.readdirSync(benchDir, { withFileTypes: true })) {
    if (!suite.isDirectory() || IGNORE.has(suite.name)) continue;
    for (const task of fs.readdirSync(path.join(benchDir, suite.name), { withFileTypes: true })) {
      if (!task.isDirectory() || IGNORE.has(task.name)) continue;
      const taskDir = path.join(benchDir, suite.name, task.name);
      if (!fs.existsSync(path.join(taskDir, "benchmark.json"))) continue;
      const acc: BenchFile[] = [];
      walk(taskDir, taskDir, acc, assets);
      acc.sort((a, b) => a.path.localeCompare(b.path));
      out[`${suite.name}/${task.name}`] = acc;
    }
  }
  return out;
}

function buildHarnessBundleTree(sampleDir: string, assets: AssetImport[]): Record<string, BenchFile[]> {
  const out: Record<string, BenchFile[]> = {};
  if (!fs.existsSync(sampleDir)) return out;
  for (const bundle of fs.readdirSync(sampleDir, { withFileTypes: true })) {
    if (!bundle.isDirectory() || IGNORE.has(bundle.name)) continue;
    const bundleDir = path.join(sampleDir, bundle.name);
    if (!fs.existsSync(path.join(bundleDir, "harness.json"))) continue;
    const acc: BenchFile[] = [];
    walk(bundleDir, bundleDir, acc, assets);
    acc.sort((a, b) => a.path.localeCompare(b.path));
    out[bundle.name] = acc;
  }
  return out;
}

function benchmarkFilesPlugin(): Plugin {
  const VID = "virtual:benchmark-files";
  const RID = "\0" + VID;
  const benchDir = path.resolve(import.meta.dirname, "..", "benchmarks");
  return {
    name: "metabench-benchmark-files",
    resolveId(id) {
      if (id === VID) return RID;
    },
    load(id) {
      if (id === RID) {
        const assets: AssetImport[] = [];
        return moduleFromTree(buildTree(benchDir, assets), assets);
      }
    },
    configureServer(server) {
      server.watcher.add(benchDir);
      const onChange = (file: string) => {
        if (!file.startsWith(benchDir)) return;
        if (/(^|\/)(\.build|\.swiftpm|node_modules|target|__pycache__|\.git)(\/|$)/.test(file)) return;
        const mod = server.moduleGraph.getModuleById(RID);
        if (mod) server.moduleGraph.invalidateModule(mod);
        server.ws.send({ type: "full-reload" });
      };
      server.watcher.on("add", onChange);
      server.watcher.on("unlink", onChange);
      server.watcher.on("change", onChange);
    },
  };
}

function harnessBundleFilesPlugin(): Plugin {
  const VID = "virtual:harness-bundle-files";
  const RID = "\0" + VID;
  const sampleDir = path.resolve(import.meta.dirname, "..", "harnesses");
  return {
    name: "metabench-harness-bundle-files",
    resolveId(id) {
      if (id === VID) return RID;
    },
    load(id) {
      if (id === RID) {
        const assets: AssetImport[] = [];
        return moduleFromTree(buildHarnessBundleTree(sampleDir, assets), assets);
      }
    },
    configureServer(server) {
      server.watcher.add(sampleDir);
      const onChange = (file: string) => {
        if (!file.startsWith(sampleDir)) return;
        if (/(^|\/)(\.git|node_modules|dist)(\/|$)/.test(file)) return;
        const mod = server.moduleGraph.getModuleById(RID);
        if (mod) server.moduleGraph.invalidateModule(mod);
        server.ws.send({ type: "full-reload" });
      };
      server.watcher.on("add", onChange);
      server.watcher.on("unlink", onChange);
      server.watcher.on("change", onChange);
    },
  };
}

function docsRedirectPlugin(): Plugin {
  const redirect = (middlewares: Connect.Server) => {
    middlewares.use((req, res, next) => {
      if (req.url !== "/docs" && !req.url?.startsWith("/docs?")) return next();
      res.writeHead(308, { Location: `/docs/${req.url.slice(5)}` });
      res.end();
    });
  };
  return {
    name: "metabench-docs-redirect",
    configureServer: (server) => redirect(server.middlewares),
    configurePreviewServer: (server) => redirect(server.middlewares),
  };
}

// ── config ─────────────────────────────────────────────────────────────────
// The landing app lives in docs/ but reads the *real* benchmark files in
// ../benchmarks, so the page is always sourced from them — and `vite dev`
// hot-reloads whenever any of those files change.
export default defineConfig({
  base: "./",
  plugins: [react(), docsRedirectPlugin(), benchmarkFilesPlugin(), harnessBundleFilesPlugin()],
  build: {
    rollupOptions: {
      input: {
        main: path.resolve(import.meta.dirname, "index.html"),
        docs: path.resolve(import.meta.dirname, "docs/index.html"),
        "docs-prerequisites": path.resolve(import.meta.dirname, "docs/prerequisites/index.html"),
        "docs-docker": path.resolve(import.meta.dirname, "docs/docker/index.html"),
        "docs-tutorials": path.resolve(import.meta.dirname, "docs/tutorials/index.html"),
        "docs-troubleshooting": path.resolve(import.meta.dirname, "docs/troubleshooting/index.html"),
        "docs-commands": path.resolve(import.meta.dirname, "docs/commands/index.html"),
        "docs-tutorials-run": path.resolve(import.meta.dirname, "docs/tutorials/run/index.html"),
        "docs-tutorials-compare": path.resolve(import.meta.dirname, "docs/tutorials/compare/index.html"),
        "docs-tutorials-benchmark": path.resolve(import.meta.dirname, "docs/tutorials/benchmark/index.html"),
        "docs-tutorials-judge": path.resolve(import.meta.dirname, "docs/tutorials/judge/index.html"),
        "docs-tutorials-harness": path.resolve(import.meta.dirname, "docs/tutorials/harness/index.html"),
        "docs-reference": path.resolve(import.meta.dirname, "docs/reference/index.html"),
        "docs-reference-benchmark-json": path.resolve(import.meta.dirname, "docs/reference/benchmark-json/index.html"),
        "docs-reference-harness-json": path.resolve(import.meta.dirname, "docs/reference/harness-json/index.html"),
        "docs-reference-run-json": path.resolve(import.meta.dirname, "docs/reference/run-json/index.html"),
        "docs-reference-result-json": path.resolve(import.meta.dirname, "docs/reference/result-json/index.html"),
        "docs-reference-judge-json": path.resolve(import.meta.dirname, "docs/reference/judge-json/index.html"),
        "docs-reference-report-json": path.resolve(import.meta.dirname, "docs/reference/report-json/index.html"),
      },
    },
  },
  server: {
    fs: { allow: [".."] }, // allow importing ../benchmarks/** and ../harnesses/**
  },
});
