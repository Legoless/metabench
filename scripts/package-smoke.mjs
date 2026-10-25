import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const temp = await mkdtemp(join(tmpdir(), "metabench-package-smoke-"));
const packDir = join(temp, "pack");
const installDir = join(temp, "install");

function run(command, args, cwd, env = process.env) {
  const result = spawnSync(command, args, {
    cwd,
    env,
    encoding: "utf8",
    maxBuffer: 20 * 1024 * 1024,
  });
  if (result.status !== 0) {
    throw new Error(
      `${command} ${args.join(" ")} failed (${result.status ?? result.signal})\n` +
        `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
    );
  }
  return result.stdout;
}

try {
  await mkdir(packDir);
  await mkdir(installDir);
  const packed = JSON.parse(
    run("npm", ["pack", "--json", "--silent", "--pack-destination", packDir], root),
  );
  assert.equal(packed.length, 1, "npm pack should produce one tarball");

  const metadata = packed[0];
  const paths = new Set(metadata.files.map((file) => file.path));
  assert.ok(paths.has("bin/metabench.js"), "tarball must contain the CLI shim");
  assert.ok(paths.has("dist/cli.js"), "tarball must contain the compiled CLI");
  assert.ok(paths.has("THIRD-PARTY-NOTICES.md"), "tarball must contain third-party notices");
  assert.ok(
    [...paths].some((path) => path.startsWith("third_party/licenses/")),
    "tarball must contain third-party license texts",
  );
  assert.ok(
    [...paths].some((path) => path.startsWith("benchmarks/") && path.endsWith("/benchmark.json")),
    "tarball must contain bundled benchmarks",
  );
  assert.ok(paths.has("harnesses/codex/harness.json"), "tarball must contain bundled harnesses");
  assert.ok(paths.has("harnesses/deepseek/harness.json"), "tarball must contain the DeepSeek harness profile");
  assert.ok(paths.has("harnesses/deepseek/Dockerfile"), "tarball must contain the DeepSeek harness installer");
  assert.ok(paths.has("harnesses/deepseek/run.mjs"), "tarball must contain the DeepSeek harness wrapper");
  assert.ok(paths.has("harnesses/cursor/run.mjs"), "tarball must contain the Cursor harness wrapper");
  assert.ok(![...paths].some((path) => path.startsWith("harnesses/") && path.endsWith(".py")), "tarball harnesses must not contain Python scripts");
  assert.ok(paths.has("clouds/digitalocean.json"), "tarball must contain the DigitalOcean cloud profile");
  const shippedCloud = JSON.parse(await readFile(join(root, "clouds", "digitalocean.json"), "utf8"));
  assert.equal(shippedCloud.context, undefined, "shipped cloud profile must not set a doctl context");
  assert.equal(shippedCloud.sshKey, undefined, "shipped cloud profile must not set an SSH key");
  assert.equal(shippedCloud.identityFile, undefined, "shipped cloud profile must not set an identity file");
  assert.equal(shippedCloud.sizes.standard, "s-2vcpu-4gb");
  assert.equal(shippedCloud.sizes.heavy, "s-4vcpu-8gb");
  assert.ok(paths.has("skills/create-benchmark/SKILL.md"), "tarball must contain bundled skills");
  assert.ok(![...paths].some((path) => path.startsWith("src/")), "tarball must not contain source files");
  assert.ok(![...paths].some((path) => path.startsWith("docs/")), "tarball must not contain the documentation app");
  assert.ok(![...paths].some((path) => path.startsWith("dist/test/")), "tarball must not contain tests");
  assert.ok(paths.has("dist/adapters/echo.js"), "tarball must contain the echo adapter the docs tell users to run");
  assert.ok(![...paths].some((path) => path.endsWith(".d.ts")), "tarball must not contain declarations");
  assert.ok(![...paths].some((path) => path.endsWith(".js.map")), "tarball must not contain source maps");
  assert.ok(![...paths].some((path) => path.includes("/.build/")), "tarball must not contain build caches");
  assert.ok(![...paths].some((path) => path.includes("/.omc/")), "tarball must not contain agent state");

  await writeFile(
    join(installDir, "package.json"),
    `${JSON.stringify({ name: "metabench-package-smoke", private: true }, null, 2)}\n`,
    "utf8",
  );
  const tarball = join(packDir, metadata.filename);
  run(
    "npm",
    ["install", "--ignore-scripts", "--no-audit", "--no-fund", "--package-lock=false", tarball],
    installDir,
  );

  const cli = join(installDir, "node_modules", ".bin", process.platform === "win32" ? "metabench.cmd" : "metabench");
  const isolatedEnv = {
    ...process.env,
    HOME: join(temp, "home"),
    METABENCH_HOME: join(temp, "metabench-home"),
  };
  const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  assert.equal(run(cli, ["--version"], installDir, isolatedEnv).trim(), pkg.version);

  const benchmarks = JSON.parse(run(cli, ["--json", "benchmark", "list"], installDir, isolatedEnv));
  const expectedBenchmarks = run("git", ["ls-files", "--", "benchmarks"], root)
    .trim()
    .split("\n")
    .filter((path) => path.endsWith("/benchmark.json"))
    .map((path) => path.split("/").slice(1, 3).join("/"))
    .sort();
  assert.deepEqual(
    benchmarks.map((entry) => entry.benchmark).sort(),
    expectedBenchmarks,
    "installed CLI must list every tracked benchmark",
  );
  assert.ok(benchmarks.every((entry) => entry.type === "Built-in"));
  const harnesses = JSON.parse(run(cli, ["--json", "harness", "list"], installDir, isolatedEnv));
  assert.deepEqual(
    harnesses.map((entry) => entry.name).sort(),
    ["antigravity", "claude-code", "claude-code-omc", "codex", "cursor", "deepseek", "grok", "kimicode", "musecode", "opencode"],
    "installed CLI must list exactly the bundled harnesses",
  );
  assert.ok(harnesses.every((entry) => entry.type === "Built-in"));

  process.stdout.write(`package smoke passed: ${metadata.filename} (${metadata.entryCount} files)\n`);
} finally {
  await rm(temp, { recursive: true, force: true });
}
