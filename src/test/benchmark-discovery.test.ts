import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discoverBenchmarks, findBenchmarkRoots, resolveBenchmark } from "../benchmarks/discovery.js";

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
