import { readdir, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadManifest, type LoadedManifest } from "./manifest.js";
import { metabenchHomes, uniquePaths } from "../util/metabench-paths.js";

export interface DiscoveredBenchmark {
  suite: string;
  task: string;
  root: string;
  manifestPath: string;
}

export async function findBenchmarksRoot(start: string): Promise<string> {
  let dir = resolve(start);
  while (true) {
    const candidate = join(dir, "benchmarks");
    try {
      const s = await stat(candidate);
      if (s.isDirectory()) return candidate;
    } catch {
      // not here
    }
    const parent = resolve(dir, "..");
    if (parent === dir) {
      throw new Error(`No "benchmarks" directory found above ${start}`);
    }
    dir = parent;
  }
}

export async function findBenchmarkRoots(
  start: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string[]> {
  const bundledRoot = await builtInBenchmarksRoot();
  const configured = env.METABENCH_HOME?.trim();
  if (configured) {
    const root = join(metabenchHomes(env, start)[0]!, "benchmarks");
    const roots: string[] = [];
    if (await isDirectory(root)) roots.push(root);
    if (bundledRoot) roots.push(bundledRoot);
    const unique = uniquePaths(roots);
    if (unique.length > 0) return unique;
    throw new Error(`No "benchmarks" directory found in ${root} or bundled with metabench`);
  }

  const homes = metabenchHomes(env, start);
  const roots: string[] = [];
  const projectRoot = homes[0] ? join(homes[0], "benchmarks") : undefined;
  if (projectRoot && (await isDirectory(projectRoot))) roots.push(projectRoot);

  const legacyRoot = await findBenchmarksRoot(start).catch(() => undefined);
  if (legacyRoot) roots.push(legacyRoot);

  const homeRoot = homes[1] ? join(homes[1], "benchmarks") : undefined;
  if (homeRoot && (await isDirectory(homeRoot))) roots.push(homeRoot);
  if (bundledRoot) roots.push(bundledRoot);

  const unique = uniquePaths(roots);
  if (unique.length > 0) return unique;
  throw new Error(`No "benchmarks" or ".metabench/benchmarks" directory found above ${start} or bundled with metabench`);
}

export async function builtInBenchmarksRoot(): Promise<string | undefined> {
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  const root = resolve(moduleDir, "..", "..", "benchmarks");
  return (await isDirectory(root)) ? root : undefined;
}

export async function discoverBenchmarks(root: string | string[]): Promise<DiscoveredBenchmark[]> {
  const roots = Array.isArray(root) ? root : [root];
  const out: DiscoveredBenchmark[] = [];
  const seen = new Set<string>();
  for (const oneRoot of roots) {
    for (const benchmark of await discoverBenchmarksInRoot(oneRoot)) {
      const slug = `${benchmark.suite}/${benchmark.task}`;
      if (seen.has(slug)) continue;
      seen.add(slug);
      out.push(benchmark);
    }
  }
  return out;
}

async function discoverBenchmarksInRoot(root: string): Promise<DiscoveredBenchmark[]> {
  const out: DiscoveredBenchmark[] = [];
  const suites = await safeReaddir(root);
  for (const suite of suites) {
    if (suite.startsWith("_") || suite.startsWith(".")) continue;
    const suiteDir = join(root, suite);
    const s = await stat(suiteDir);
    if (!s.isDirectory()) continue;
    const tasks = await safeReaddir(suiteDir);
    for (const task of tasks) {
      if (task.startsWith("_") || task.startsWith(".")) continue;
      const taskDir = join(suiteDir, task);
      const ts = await stat(taskDir);
      if (!ts.isDirectory()) continue;
      const manifestPath = join(taskDir, "benchmark.json");
      try {
        const s2 = await stat(manifestPath);
        if (s2.isFile()) {
          out.push({ suite, task, root, manifestPath });
        }
      } catch {
        // skip dirs without manifest
      }
    }
  }
  return out;
}

export async function resolveBenchmark(root: string | string[], slug: string): Promise<LoadedManifest> {
  const [suite, task] = slug.split("/");
  if (!suite || !task) {
    throw new Error(`Benchmark must be specified as "<suite>/<task>", got "${slug}"`);
  }
  const roots = Array.isArray(root) ? root : [root];
  for (const oneRoot of roots) {
    const manifestPath = join(oneRoot, suite, task, "benchmark.json");
    if (!(await isFile(manifestPath))) continue;
    const loaded = await loadManifest(manifestPath);
    if (loaded.manifest.suite !== suite || loaded.manifest.task !== task) {
      throw new Error(
        `Manifest suite/task mismatch: directory says ${suite}/${task}, manifest says ${loaded.manifest.suite}/${loaded.manifest.task}`,
      );
    }
    return loaded;
  }
  const manifestPath = join(roots[0] ?? ".", suite, task, "benchmark.json");
  const loaded = await loadManifest(manifestPath);
  if (loaded.manifest.suite !== suite || loaded.manifest.task !== task) {
    throw new Error(
      `Manifest suite/task mismatch: directory says ${suite}/${task}, manifest says ${loaded.manifest.suite}/${loaded.manifest.task}`,
    );
  }
  return loaded;
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

async function safeReaddir(dir: string): Promise<string[]> {
  try {
    return await readdir(dir);
  } catch {
    return [];
  }
}
