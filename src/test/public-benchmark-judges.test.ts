import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFile, mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

test("bundled benchmarks do not ship legacy reference directories", async () => {
  const suites = await readdir(join(repoRoot, "benchmarks"), { withFileTypes: true });
  for (const suite of suites.filter((entry) => entry.isDirectory())) {
    const tasks = await readdir(join(repoRoot, "benchmarks", suite.name), { withFileTypes: true });
    for (const task of tasks.filter((entry) => entry.isDirectory())) {
      const entries = await readdir(join(repoRoot, "benchmarks", suite.name, task.name));
      assert.equal(entries.includes("reference"), false, `${suite.name}/${task.name} has a legacy reference directory`);
    }
  }
});

function run(command: string, args: string[], env: NodeJS.ProcessEnv): Promise<void> {
  return new Promise((resolveRun, rejectRun) => {
    execFile(command, args, { env, timeout: 30_000 }, (error, _stdout, stderr) => {
      if (error) rejectRun(new Error(`${command} failed: ${error.message}\n${stderr}`));
      else resolveRun();
    });
  });
}

test("case-based judges report partial correctness as completion only", async () => {
  const benchmarks = [
    ["apps", "factorial-zeros"],
    ["robustness", "bytesize"],
  ] as const;
  const root = await mkdtemp(join(tmpdir(), "metabench-completion-judges-"));

  try {
    for (const [suite, benchmark] of benchmarks) {
      const judgeDir = join(repoRoot, "benchmarks", suite, benchmark, "judge");
      const fixturesPath = join(judgeDir, "fixtures.json");
      const fixtures = JSON.parse(await readFile(fixturesPath, "utf8"));
      const cases = [...fixtures.cases.core, ...fixtures.cases.edge];
      const outputs = cases.map((entry: { expected: unknown }) => String(entry.expected));
      outputs[outputs.length - 1] = "__wrong__";
      const responsesPath = join(root, `${benchmark}-responses.json`);
      const outPath = join(root, `${benchmark}-out.json`);
      await writeFile(responsesPath, JSON.stringify({ outputs }), "utf8");

      await run(process.execPath, [join(judgeDir, "judge.cjs"), fixturesPath, responsesPath], {
        ...process.env,
        METABENCH_OUT: outPath,
      });
      const result = JSON.parse(await readFile(outPath, "utf8"));
      assert.equal(result.completion, (cases.length - 1) / cases.length);
      assert.equal("score" in result, false);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("pathways matches path IDs and ignores sample density while enforcing direction", async () => {
  const judgeDir = join(repoRoot, "benchmarks", "kingdomslashers", "pathways", "judge");
  const expectedPath = join(judgeDir, "expected-paths.json");
  const judgePath = join(judgeDir, "judge.cjs");
  const expected = JSON.parse(await readFile(expectedPath, "utf8"));
  const root = await mkdtemp(join(tmpdir(), "metabench-pathways-judge-"));

  async function completion(name: string, prediction: unknown): Promise<number> {
    const predictionPath = join(root, `${name}.json`);
    const outPath = join(root, `${name}-out.json`);
    await writeFile(predictionPath, JSON.stringify(prediction), "utf8");
    await run(process.execPath, [judgePath, expectedPath, predictionPath], { ...process.env, METABENCH_OUT: outPath });
    return JSON.parse(await readFile(outPath, "utf8")).completion;
  }

  try {
    const reordered = structuredClone(expected);
    for (const level of reordered.levels) level.paths.reverse();

    const resampled = structuredClone(expected);
    for (const level of resampled.levels) {
      for (const path of level.paths) path.points = path.points.flatMap((point: unknown) => [point, point]);
    }

    const reversed = structuredClone(expected);
    for (const level of reversed.levels) {
      for (const path of level.paths) path.points.reverse();
    }

    assert.equal(await completion("exact", expected), 1);
    assert.equal(await completion("reordered", reordered), 1);
    assert.equal(await completion("resampled", resampled), 1);
    assert.ok(await completion("reversed", reversed) < 0.85);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("README typo judges accept only the complete corrected expected file", async () => {
  const cases = [
    ["eddiebotui-readme-typo", "- [Running the tests](#running-the-tests)\n"],
    ["tyracraft-readme-grammar", "It's a Minecraft for Play Station 2 built with Tyra Engine!\n"],
  ] as const;
  const root = await mkdtemp(join(tmpdir(), "metabench-readme-judges-"));

  try {
    for (const [benchmark, content] of cases) {
      const workspace = join(root, benchmark);
      const outPath = join(root, `${benchmark}.json`);
      const judgeDir = join(repoRoot, "benchmarks", "github", benchmark, "judge");
      await mkdir(workspace);
      await writeFile(join(workspace, "README.md"), content, "utf8");
      await run("sh", [join(judgeDir, "run.sh")], {
        ...process.env,
        METABENCH_WORKSPACE: workspace,
        METABENCH_OUT: outPath,
      });
      assert.equal(JSON.parse(await readFile(outPath, "utf8")).completion, 0);

      await copyFile(join(judgeDir, "expected", "README.md"), join(workspace, "README.md"));
      await run("sh", [join(judgeDir, "run.sh")], {
        ...process.env,
        METABENCH_WORKSPACE: workspace,
        METABENCH_OUT: outPath,
      });
      assert.equal(JSON.parse(await readFile(outPath, "utf8")).completion, 1);

      if (benchmark === "tyracraft-readme-grammar") {
        const readme = await readFile(join(workspace, "README.md"), "utf8");
        await writeFile(
          join(workspace, "README.md"),
          readme.replace(
            "It's Minecraft for the PlayStation 2 built with Tyra Engine!",
            "It's a Minecraft for PlayStation 2 built with Tyra Engine!",
          ),
          "utf8",
        );
        await run("sh", [join(judgeDir, "run.sh")], {
          ...process.env,
          METABENCH_WORKSPACE: workspace,
          METABENCH_OUT: outPath,
        });
        assert.equal(JSON.parse(await readFile(outPath, "utf8")).completion, 1);
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
