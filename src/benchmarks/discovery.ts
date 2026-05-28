import { readdir, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { loadManifest, type LoadedManifest } from "./manifest.js";

export interface DiscoveredBenchmark {
  suite: string;
  task: string;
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

export async function discoverBenchmarks(root: string): Promise<DiscoveredBenchmark[]> {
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
          out.push({ suite, task, manifestPath });
        }
      } catch {
        // skip dirs without manifest
      }
    }
  }
  return out;
}

export async function resolveBenchmark(root: string, slug: string): Promise<LoadedManifest> {
  const [suite, task] = slug.split("/");
  if (!suite || !task) {
    throw new Error(`Benchmark must be specified as "<suite>/<task>", got "${slug}"`);
  }
  const manifestPath = join(root, suite, task, "benchmark.json");
  const loaded = await loadManifest(manifestPath);
  if (loaded.manifest.suite !== suite || loaded.manifest.task !== task) {
    throw new Error(
      `Manifest suite/task mismatch: directory says ${suite}/${task}, manifest says ${loaded.manifest.suite}/${loaded.manifest.task}`,
    );
  }
  return loaded;
}

async function safeReaddir(dir: string): Promise<string[]> {
  try {
    return await readdir(dir);
  } catch {
    return [];
  }
}
