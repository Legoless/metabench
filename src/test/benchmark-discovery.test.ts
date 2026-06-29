import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discoverBenchmarks, findBenchmarkRoots, resolveBenchmark } from "../benchmarks/discovery.js";
import { main } from "../cli.js";

async function writeBenchmark(root: string, suite: string, task: string, prompt: string): Promise<void> {
  const dir = join(root, suite, task);
  await mkdir(join(dir, "workspace"), { recursive: true });
  await writeFile(join(dir, "prompt.md"), prompt, "utf8");
  await writeFile(
    join(dir, "benchmark.json"),
    JSON.stringify(
      {
        schema: "metabench/benchmark/v1",
        suite,
        task,
        title: `${suite}/${task}`,
        prompt_file: "prompt.md",
        instructions: [
          {
            id: "node",
            language: "node",
            workspace_template: "workspace",
            expectedOutputs: ["solve.js"],
            respond_command: "node respond.js",
            judge_command: "node judge.js",
          },
        ],
      },
      null,
      2,
    ) + "\n",
    "utf8",
  );
}

test("benchmark discovery merges project-local before home", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-benchmark-roots-"));
  const project = join(root, "project");
  const home = join(root, "home");
  const projectBenchmarks = join(project, ".metabench", "benchmarks");
  const homeBenchmarks = join(home, ".metabench", "benchmarks");

  await mkdir(project, { recursive: true });
  await writeBenchmark(projectBenchmarks, "shared", "task", "project prompt\n");
  await writeBenchmark(homeBenchmarks, "shared", "task", "home prompt\n");
  await writeBenchmark(homeBenchmarks, "home", "only", "home-only prompt\n");

  try {
    const roots = await findBenchmarkRoots(project, { HOME: home });
    assert.deepEqual(roots, [projectBenchmarks, homeBenchmarks]);

    const discovered = await discoverBenchmarks(roots);
    assert.deepEqual(discovered.map((b) => `${b.suite}/${b.task}`).sort(), ["home/only", "shared/task"]);

    assert.equal((await resolveBenchmark(roots, "shared/task")).prompt, "project prompt\n");
    assert.equal((await resolveBenchmark(roots, "home/only")).prompt, "home-only prompt\n");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("CLI benchmark list command lists discovered benchmarks", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-cli-benchmark-"));
  const home = join(root, "home");
  const benchmarksDir = join(home, "benchmarks");
  await writeBenchmark(benchmarksDir, "alpha", "one", "prompt one\n");
  await writeBenchmark(benchmarksDir, "alpha", "two", "prompt two\n");
  await writeBenchmark(benchmarksDir, "beta", "three", "prompt three\n");

  const priorMetabenchHome = process.env.METABENCH_HOME;
  const priorCwd = process.cwd();
  const priorLog = console.log;
  const captured: string[] = [];
  process.env.METABENCH_HOME = home;
  process.chdir(root);
  console.log = (...args: unknown[]) => captured.push(args.join(" "));
  try {
    await main(["node", "metabench", "benchmark", "list"]);
    const sorted = captured.slice().sort();
    assert.deepEqual(sorted, ["alpha/one", "alpha/two", "beta/three"]);
  } finally {
    console.log = priorLog;
    process.chdir(priorCwd);
    if (priorMetabenchHome === undefined) delete process.env.METABENCH_HOME;
    else process.env.METABENCH_HOME = priorMetabenchHome;
    await rm(root, { recursive: true, force: true });
  }
});
