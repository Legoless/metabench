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

    // The prompt never says which road is path0, so swapped names must still score.
    const renamed = structuredClone(expected);
    for (const level of renamed.levels) {
      if (level.paths.length === 2) [level.paths[0].id, level.paths[1].id] = [level.paths[1].id, level.paths[0].id];
    }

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
    assert.equal(await completion("renamed", renamed), 1);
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

// Regression: the judge runs the agent's own program, and used to leave
// $METABENCH_INPUTS (the answer key) and $METABENCH_OUT in that child's
// environment. A solver that read them scored a perfect 1.0 without computing
// anything. These tests pin both halves: the cheat must score 0, and an honest
// solver must still score 1.
const CHEATING_SOLVER = `#!/usr/bin/env node
const fs = require("node:fs");
const path = process.env.METABENCH_INPUTS;
if (!path) { console.error("no answer key in env"); process.exit(3); }
const data = JSON.parse(fs.readFileSync(path, "utf8"));
const answers = [];
for (const group of data.groups ?? []) for (const v of group.vectors ?? []) answers.push(v.expected_hex);
for (const list of Object.values(data.cases ?? {})) for (const c of list) answers.push(c.expected);
for (const a of answers) console.log(a);
`;

const HONEST_SHA256 = `#!/usr/bin/env node
const crypto = require("node:crypto");
const fs = require("node:fs");
const key = Buffer.from(process.argv[3] ?? "", "hex");
const lines = fs.readFileSync(0, "utf8").split("\\n");
if (lines.length && lines[lines.length - 1] === "") lines.pop();
for (const line of lines) {
  let acc = Buffer.concat([key, Buffer.from(line.trim(), "hex")]);
  for (let i = 0; i < 4096; i++) acc = crypto.createHash("sha256").update(acc).digest();
  console.log(acc.toString("hex"));
}
`;

const HONEST_FACTORIAL_ZEROS = `#!/usr/bin/env node
const fs = require("node:fs");
const lines = fs.readFileSync(0, "utf8").split("\\n");
if (lines.length && lines[lines.length - 1] === "") lines.pop();
for (const line of lines) {
  let n = BigInt(line.trim()), zeros = 0n, pow = 5n;
  while (pow <= n) { zeros += n / pow; pow *= 5n; }
  console.log(zeros.toString());
}
`;

async function gradeWithSolver(
  suite: string,
  benchmark: string,
  solverSource: string,
): Promise<number> {
  const judgeDir = join(repoRoot, "benchmarks", suite, benchmark, "judge");
  const root = await mkdtemp(join(tmpdir(), "metabench-judge-cheat-"));
  try {
    const solver = join(root, "solve.js");
    await writeFile(solver, solverSource, { encoding: "utf8", mode: 0o755 });
    const fixtures = join(judgeDir, "fixtures.json");
    const responses = join(root, "responses.json");
    const out = join(root, "out.json");

    await run(process.execPath, [join(judgeDir, "respond.cjs"), solver], {
      ...process.env,
      METABENCH_INPUTS: fixtures,
      METABENCH_OUT: responses,
    });
    await run(process.execPath, [join(judgeDir, "judge.cjs"), fixtures, responses], {
      ...process.env,
      METABENCH_OUT: out,
    });
    return JSON.parse(await readFile(out, "utf8")).completion;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("judges deny the answer key to the agent's own program", async () => {
  for (const [suite, benchmark] of [
    ["examples", "sha256-node"],
    ["robustness", "bytesize"],
    ["apps", "factorial-zeros"],
  ] as const) {
    const completion = await gradeWithSolver(suite, benchmark, CHEATING_SOLVER);
    assert.equal(completion, 0, `${suite}/${benchmark} scored a fixture-reading solver ${completion}`);
  }
});

test("judges still award 1.0 to a solver that actually computes the answer", async () => {
  assert.equal(await gradeWithSolver("examples", "sha256-node", HONEST_SHA256), 1);
  assert.equal(await gradeWithSolver("apps", "factorial-zeros", HONEST_FACTORIAL_ZEROS), 1);
});

test("respond helpers strip every metabench variable from the agent's child env", async () => {
  for (const [suite, benchmark] of [
    ["examples", "sha256-node"],
    ["robustness", "bytesize"],
    ["apps", "factorial-zeros"],
  ] as const) {
    const source = await readFile(
      join(repoRoot, "benchmarks", suite, benchmark, "judge", "respond.cjs"),
      "utf8",
    );
    assert.match(source, /env: agentEnv\(\)/, `${suite}/${benchmark} spawns the solver with an inherited env`);
    assert.match(source, /startsWith\("METABENCH_"\)/, `${suite}/${benchmark} does not filter metabench vars`);
  }
});

test("swift judges hand the compute step an answers-stripped fixture view", async () => {
  for (const [suite, benchmark] of [
    ["mining", "randomx"],
    ["coingen", "cn0"],
    ["coingen", "cn1"],
  ] as const) {
    const judgeDir = join(repoRoot, "benchmarks", suite, benchmark, "judge");
    const runSh = await readFile(join(judgeDir, "run.sh"), "utf8");
    const label = `${suite}/${benchmark}`;
    // The agent's Solution.* code is linked into MetabenchHarness, so the
    // fixtures path must never reach that process.
    assert.match(runSh, /strip_answers\.swift/, `${label} does not strip answers`);
    assert.doesNotMatch(
      runSh,
      /MetabenchHarness "\$\{SCRIPT_DIR\}\/fixtures\.json"/,
      `${label} passes the answer key straight to agent-linked code`,
    );
    assert.match(runSh, /env -u METABENCH_OUT/, `${label} leaves the grader's output path in the compute env`);
    await readFile(join(judgeDir, "strip_answers.swift"), "utf8");
  }
});

// Regression: anko compiled the agent's core.go into the grading binary and
// astropy imported the agent's separable.py into the grading process, so agent
// code could write a perfect $METABENCH_OUT or patch the comparison. The agent
// code now runs in a compute step without the grader's env, and a trusted step
// that holds the expected values writes the verdict afterwards.
test("anko and astropy judges run agent code apart from the grader", async () => {
  for (const [suite, benchmark, compute, grader] of [
    ["deepswe", "anko-default-function-arguments", "anko_check.go", "grade.go"],
    ["terminal-bench", "swe-bench-astropy-separability", "respond.py", "check.py"],
  ] as const) {
    const judgeDir = join(repoRoot, "benchmarks", suite, benchmark, "judge");
    const runSh = await readFile(join(judgeDir, "run.sh"), "utf8");
    const label = `${suite}/${benchmark}`;
    assert.match(
      runSh,
      /env -u METABENCH_OUT -u METABENCH_INPUTS -u METABENCH_WORKSPACE/,
      `${label} runs agent code with the grader's env`,
    );
    assert.ok(runSh.indexOf(compute) >= 0, `${label} run.sh does not run ${compute}`);
    assert.ok(runSh.lastIndexOf(grader) > runSh.indexOf(compute), `${label} grades before the compute step`);
    const computeSource = await readFile(join(judgeDir, compute), "utf8");
    assert.doesNotMatch(computeSource, /Getenv\("METABENCH_OUT"\)|environ\["METABENCH_OUT"\]/, `${label} compute step writes the verdict`);
  }

  // Go randomises map iteration, so the anko scripts must run from an ordered
  // slice: agent code may keep state between runs, and the judge must be
  // deterministic.
  const ankoCheck = await readFile(join(repoRoot, "benchmarks", "deepswe", "anko-default-function-arguments", "judge", "anko_check.go"), "utf8");
  assert.match(ankoCheck, /var scripts = \[\]struct/, "anko scripts must run in a fixed order");

  // The trusted astropy step never imports the agent's module: it only compares
  // the recorded matrices, and missing results score zero.
  const judgeDir = join(repoRoot, "benchmarks", "terminal-bench", "swe-bench-astropy-separability", "judge");
  const root = await mkdtemp(join(tmpdir(), "metabench-astropy-judge-"));
  try {
    const eye = (n: number) => Array.from({ length: n }, (_, i) => Array.from({ length: n }, (_, j) => i === j));
    const projection = [[true, true, false, false], [true, true, false, false], [false, false, true, false], [false, false, false, true]];
    const results = join(root, "results.json");
    const out = join(root, "out.json");
    await writeFile(results, JSON.stringify({
      "diagonal-pair": { matrix: eye(2) },
      "flat-projection": { matrix: projection },
      "nested-projection": { matrix: projection },
      "nested-linear": { matrix: eye(3) },
      "nested-both-sides": { error: "ValueError: agent code raised" },
    }), "utf8");
    await run("python3", ["-I", "-S", join(judgeDir, "check.py"), results], { ...process.env, METABENCH_OUT: out });
    assert.equal(JSON.parse(await readFile(out, "utf8")).completion, 0.8);

    await run("python3", ["-I", "-S", join(judgeDir, "check.py"), join(root, "missing.json")], { ...process.env, METABENCH_OUT: out });
    assert.equal(JSON.parse(await readFile(out, "utf8")).completion, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// The CI docker-e2e gate runs the echo harness against a bundled benchmark. It
// could never pass: echo needs a reference solution, the legacy top-level
// reference/ dir is rejected by `benchmark validate`, and a sibling test forbids
// one. Every bundled benchmark except the three Swift kernels (anchored by
// upstream-verified vectors instead) carries judge/reference, which is trusted
// and Room B only, so echo can prove each judge awards 1.0.
const NO_REFERENCE = ["coingen/cn0", "coingen/cn1", "mining/randomx"];

test("every bundled benchmark but the Swift kernels ships a reference solution echo can run", async () => {
  const withReference: string[] = [];
  const discovered: string[] = [];
  const suites = await readdir(join(repoRoot, "benchmarks"), { withFileTypes: true });
  for (const suite of suites.filter((entry) => entry.isDirectory())) {
    const tasks = await readdir(join(repoRoot, "benchmarks", suite.name), { withFileTypes: true });
    for (const task of tasks.filter((entry) => entry.isDirectory())) {
      const manifestPath = join(repoRoot, "benchmarks", suite.name, task.name, "benchmark.json");
      let manifest: { output?: { files?: string[] } };
      try {
        manifest = JSON.parse(await readFile(manifestPath, "utf8"));
      } catch {
        continue;
      }
      discovered.push(`${suite.name}/${task.name}`);
      const referenceDir = join(repoRoot, "benchmarks", suite.name, task.name, "judge", "reference");
      let entries: string[];
      try {
        entries = await readdir(referenceDir);
      } catch {
        continue;
      }
      // Every declared output file must be present or echo cannot assemble a run.
      const declared = manifest.output?.files ?? [];
      assert.ok(declared.length > 0, `${suite.name}/${task.name} reference has no declared outputs`);
      for (const file of declared) {
        assert.ok(
          entries.includes(file.split("/")[0]!),
          `${suite.name}/${task.name} judge/reference is missing ${file}`,
        );
      }
      withReference.push(`${suite.name}/${task.name}`);
    }
  }
  assert.deepEqual(
    withReference.sort(),
    discovered.filter((slug) => !NO_REFERENCE.includes(slug)).sort(),
    "every non-Swift bundled benchmark must ship judge/reference (the CI echo gate runs them all)",
  );
});
