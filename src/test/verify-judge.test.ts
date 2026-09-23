import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { requireDockerFixtureImage } from "./docker-fixture.js";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const cliPath = join(repoRoot, "bin", "metabench.js");

function runCli(args: string[]): Promise<{ exitCode: number; output: string }> {
  return new Promise((resolveRun) => {
    execFile(
      process.execPath,
      [cliPath, ...args],
      {
        cwd: repoRoot,
        // Isolated from host METABENCH_* knobs and the repo-root .env.
        env: {
          ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("METABENCH_"))),
          METABENCH_ENV_FILE: join(tmpdir(), `metabench-no-dotenv-${process.pid}`, ".env"),
          METABENCH_TEST_ECHO_ADAPTER: "1",
        },
        timeout: 540_000,
        maxBuffer: 32 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        const code = (err as NodeJS.ErrnoException | null)?.code;
        resolveRun({ exitCode: err ? (typeof code === "number" ? code : -1) : 0, output: `${stdout}\n${stderr}` });
      },
    );
  });
}

// --verify-judge grades the same agent output twice. A judge that disagrees with
// itself must fail the run, not become one more infra_error repeat that silently
// leaves the denominator while the command still exits 0. This judge remembers
// its first pass in a host-mounted state dir, so the second verdict always differs.
test("--verify-judge fails the run when the judge is nondeterministic", { timeout: 600_000 }, async (t) => {
  await requireDockerFixtureImage();

  const root = await mkdtemp(join(tmpdir(), "metabench-verify-judge-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const state = join(root, "state");
  const dir = join(root, "benchmarks", "tstx", "flaky");
  await mkdir(state);
  await mkdir(join(dir, "workspace"), { recursive: true });
  await mkdir(join(dir, "judge", "reference"), { recursive: true });
  await writeFile(join(dir, "prompt.md"), "Write 42 to answer.txt.\n");
  await writeFile(join(dir, "Dockerfile"), "FROM node:22-slim\n");
  await writeFile(join(dir, "judge", "reference", "answer.txt"), "42\n");
  await writeFile(
    join(dir, "judge", "judge.js"),
    [
      "const fs = require('fs');",
      "const seen = fs.existsSync('/state/graded');",
      "fs.writeFileSync('/state/graded', '1');",
      "fs.writeFileSync(process.env.METABENCH_OUT, JSON.stringify({ completion: seen ? 0 : 1 }));",
      "",
    ].join("\n"),
  );
  await writeFile(
    join(dir, "benchmark.json"),
    JSON.stringify({
      suite: "tstx",
      id: "flaky",
      title: "Nondeterministic judge",
      output: { files: ["answer.txt"] },
      docker: { mounts: [{ host: state, container: "/state", readonly: false }] },
      judge: { command: "node judge/judge.js" },
    }),
  );

  const res = await runCli([
    "--root-dir", root,
    "run",
    "--harness", "echo",
    "--benchmark", "tstx/flaky",
    "--repeats", "2",
    "--verify-judge",
    "--results-dir", join(root, "results"),
  ]);
  assert.notEqual(res.exitCode, 0, res.output);
  assert.match(res.output, /judge is not deterministic/);
  assert.doesNotMatch(res.output, /failed \(infra_error\)/);
});
