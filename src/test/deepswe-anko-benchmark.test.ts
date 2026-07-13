import { execFile } from "node:child_process";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const benchmarkDir = join(repoRoot, "benchmarks", "deepswe", "anko-default-function-arguments");
const outputs = ["core/core.go", "parser/default_args.go", "parser/lexer.go"];

function runGo(args: string[], env: NodeJS.ProcessEnv): Promise<void> {
  return new Promise((resolveRun, rejectRun) => {
    execFile("go", args, { cwd: benchmarkDir, env, timeout: 60_000 }, (err, _stdout, stderr) => {
      if (err) rejectRun(new Error(`go ${args.join(" ")} failed: ${err.message}\n${stderr}`));
      else resolveRun();
    });
  });
}

test("deepswe/anko response helper treats output paths as arguments, not Go sources", async (t) => {
  const manifest = JSON.parse(
    await readFile(join(benchmarkDir, "benchmark.json"), "utf8"),
  ) as { judge: { command: string } };
  assert.match(
    manifest.judge.command,
    /go run judge\/respond\.go -- core\/core\.go parser\/default_args\.go parser\/lexer\.go/,
  );

  const root = await mkdtemp(join(tmpdir(), "metabench-anko-respond-"));
  try {
    for (const rel of outputs) {
      const path = join(root, rel);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, `// ${rel}\n`, "utf8");
    }
    const outPath = join(root, "responses.json");
    try {
      await runGo(["run", "judge/respond.go", "--", ...outputs], {
        ...process.env,
        METABENCH_WORKSPACE: root,
        METABENCH_OUT: outPath,
      });
    } catch (err) {
      if ((err as Error).message.includes("ENOENT")) {
        t.skip("go is not available");
        return;
      }
      throw err;
    }

    const payload = JSON.parse(await readFile(outPath, "utf8")) as {
      files: Record<string, string>;
      missing: string[];
    };
    assert.deepEqual(Object.keys(payload.files).sort(), [...outputs].sort());
    assert.deepEqual(payload.missing, []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
