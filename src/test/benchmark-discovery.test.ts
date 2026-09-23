import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { discoverBenchmarks, findBenchmarkRoots, resolveBenchmark } from "../benchmarks/discovery.js";
import { main } from "../cli.js";

// Keep the developer's untracked repo-root .env out of CLI runs under test.
process.env.METABENCH_ENV_FILE = join(tmpdir(), `metabench-no-dotenv-${process.pid}`, ".env");

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const bundledBenchmarks = join(repoRoot, "benchmarks");

async function writeBenchmark(root: string, suite: string, task: string, prompt: string): Promise<void> {
  const dir = join(root, suite, task);
  await mkdir(join(dir, "workspace"), { recursive: true });
  await writeFile(join(dir, "prompt.md"), prompt, "utf8");
  await writeFile(
    join(dir, "benchmark.json"),
    JSON.stringify(
      {
        suite,
        id: task,
        title: `${suite}/${task}`,
        language: "node",
        output: { files: ["solve.js"] },
        judge: { command: "node judge.js" },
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
    assert.deepEqual(roots, [projectBenchmarks, homeBenchmarks, bundledBenchmarks]);

    const discovered = await discoverBenchmarks(roots);
    const discoveredSlugs = discovered.map((b) => `${b.suite}/${b.task}`);
    assert.ok(discoveredSlugs.includes("home/only"));
    assert.ok(discoveredSlugs.includes("shared/task"));
    assert.ok(discoveredSlugs.includes("examples/sha256-node"));

    assert.equal((await resolveBenchmark(roots, "shared/task")).prompt, "project prompt\n");
    assert.equal((await resolveBenchmark(roots, "home/only")).prompt, "home-only prompt\n");
    await assert.rejects(
      () => resolveBenchmark(roots, "home/onyl"),
      /^Error: Unknown benchmark "home\/onyl"\. Run 'metabench benchmark list'$/,
    );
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
    const stdout = captured.join("\n");
    assert.match(stdout, /Benchmark/);
    assert.match(stdout, /Type/);
    assert.match(stdout, /alpha\/one/);
    assert.match(stdout, /alpha\/two/);
    assert.match(stdout, /beta\/three/);
    assert.match(stdout, /examples\/sha256-node/);
  } finally {
    console.log = priorLog;
    process.chdir(priorCwd);
    if (priorMetabenchHome === undefined) delete process.env.METABENCH_HOME;
    else process.env.METABENCH_HOME = priorMetabenchHome;
    await rm(root, { recursive: true, force: true });
  }
});

test("CLI benchmark list labels project, user, and built-in benchmark types", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-cli-benchmark-types-"));
  const project = join(root, "project");
  const home = join(root, "home");
  const projectBenchmarks = join(project, ".metabench", "benchmarks");
  const homeBenchmarks = join(home, ".metabench", "benchmarks");
  await writeBenchmark(projectBenchmarks, "project", "one", "project prompt\n");
  await writeBenchmark(homeBenchmarks, "user", "one", "user prompt\n");

  const priorMetabenchHome = process.env.METABENCH_HOME;
  const priorHome = process.env.HOME;
  const priorCwd = process.cwd();
  const priorLog = console.log;
  const captured: string[] = [];
  delete process.env.METABENCH_HOME;
  process.env.HOME = home;
  process.chdir(project);
  console.log = (...args: unknown[]) => captured.push(args.join(" "));
  try {
    await main(["node", "metabench", "benchmark", "list"]);
    const stdout = captured.join("\n");
    assert.match(stdout, /Benchmark\s+Type/);
    assert.match(stdout, /project\/one\s+Project/);
    assert.match(stdout, /user\/one\s+User/);
    assert.match(stdout, /examples\/sha256-node\s+Built-in/);
  } finally {
    console.log = priorLog;
    process.chdir(priorCwd);
    if (priorMetabenchHome === undefined) delete process.env.METABENCH_HOME;
    else process.env.METABENCH_HOME = priorMetabenchHome;
    if (priorHome === undefined) delete process.env.HOME;
    else process.env.HOME = priorHome;
    await rm(root, { recursive: true, force: true });
  }
});

test("CLI benchmark list command emits parseable JSON with --json", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-cli-benchmark-json-"));
  const home = join(root, "home");
  const benchmarksDir = join(home, "benchmarks");
  await writeBenchmark(benchmarksDir, "alpha", "one", "prompt one\n");

  const priorMetabenchHome = process.env.METABENCH_HOME;
  const priorCwd = process.cwd();
  const priorLog = console.log;
  const captured: string[] = [];
  process.env.METABENCH_HOME = home;
  process.chdir(root);
  console.log = (...args: unknown[]) => captured.push(args.join(" "));
  try {
    await main(["node", "metabench", "--json", "benchmark", "list"]);
    assert.equal(captured.length, 1);
    const benchmarks = JSON.parse(captured[0]!) as Array<{ benchmark: string; type: string }>;
    assert.ok(benchmarks.some((benchmark) => benchmark.benchmark === "alpha/one" && benchmark.type === "Project"));
    assert.ok(
      benchmarks.some((benchmark) => benchmark.benchmark === "examples/sha256-node" && benchmark.type === "Built-in"),
    );
    assert.doesNotMatch(captured[0]!, /\x1B\[/);
  } finally {
    console.log = priorLog;
    process.chdir(priorCwd);
    if (priorMetabenchHome === undefined) delete process.env.METABENCH_HOME;
    else process.env.METABENCH_HOME = priorMetabenchHome;
    await rm(root, { recursive: true, force: true });
  }
});

test("CLI benchmark list falls back to bundled benchmarks outside a benchmarks tree", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-cli-outside-"));
  const home = join(root, "home");
  await mkdir(home, { recursive: true });

  const priorMetabenchHome = process.env.METABENCH_HOME;
  const priorHome = process.env.HOME;
  const priorCwd = process.cwd();
  const priorLog = console.log;
  const captured: string[] = [];
  delete process.env.METABENCH_HOME;
  process.env.HOME = home;
  process.chdir(root);
  console.log = (...args: unknown[]) => captured.push(args.join(" "));
  try {
    await main(["node", "metabench", "benchmark", "list"]);
    const stdout = captured.join("\n");
    assert.match(stdout, /examples\/sha256-node/);
    assert.match(stdout, /coingen\/cn1/);
  } finally {
    console.log = priorLog;
    process.chdir(priorCwd);
    if (priorMetabenchHome === undefined) delete process.env.METABENCH_HOME;
    else process.env.METABENCH_HOME = priorMetabenchHome;
    if (priorHome === undefined) delete process.env.HOME;
    else process.env.HOME = priorHome;
    await rm(root, { recursive: true, force: true });
  }
});
