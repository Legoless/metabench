import { Command } from "commander";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { getAdapter, listAdapters } from "./adapters/registry.js";
import { discoverBenchmarks, findBenchmarksRoot, resolveBenchmark } from "./benchmarks/discovery.js";
import { refreshFixtures } from "./benchmarks/refresh-fixtures.js";
import { buildAuditReport, validateBenchmark, type BenchmarkAudit } from "./benchmarks/validate.js";
import { buildReport, loadSummaries, renderMarkdown, writeReport } from "./results/report.js";
import { runBenchmark } from "./runner/orchestrator.js";
import { loadDotenv } from "./util/dotenv.js";

const VERSION = "0.1.0";

export async function main(argv: string[] = process.argv): Promise<void> {
  // Load harness auth + config from a local .env (cwd, or METABENCH_ENV_FILE)
  // before anything reads process.env. Shell-exported vars win; .env fills the
  // rest. Done first so every command and adapter sees the values.
  const env = loadDotenv({ file: process.env.METABENCH_ENV_FILE });
  if (env.applied.length > 0) {
    process.stderr.write(
      `[metabench] loaded ${env.applied.length} var(s) from ${env.path}: ${env.applied.join(", ")}\n`,
    );
  }

  const program = new Command();
  program
    .name("metabench")
    .description("Benchmark framework for AI agent harnesses and models")
    .version(VERSION);

  program
    .command("run")
    .description("Run a benchmark against a harness")
    .requiredOption("--harness <name>", "Harness adapter name")
    .requiredOption("--benchmark <slug>", 'Benchmark slug as "suite/task"')
    .option("--track <id>", "Track id (default: first enabled track)")
    .option("--model <model>", "Model alias to pass to the adapter")
    .option("--repeat <n>", "Number of agent runs to execute (default 3)", (v) => parseInt(v, 10), 3)
    .option("--results-dir <path>", "Results output directory", "results")
    .option("--benchmarks-dir <path>", "Benchmarks root directory")
    .option("--rebench-reference", "Force re-measurement of reference perf (ignore cache)")
    .option("--no-docker", "Run test/perf on the host instead of in per-benchmark Docker containers")
    .action(async (opts) => {
      const benchmarksRoot = opts.benchmarksDir
        ? resolve(opts.benchmarksDir)
        : await findBenchmarksRoot(process.cwd());
      const loaded = await resolveBenchmark(benchmarksRoot, opts.benchmark);
      const adapter = getAdapter(opts.harness, { model: opts.model });
      const resultsRoot = resolve(opts.resultsDir);
      const repeat = Math.max(1, opts.repeat ?? 3);

      console.error(
        `[metabench] harness=${adapter.name} benchmark=${loaded.manifest.suite}/${loaded.manifest.task} repeat=${repeat} docker=${opts.docker !== false}`,
      );
      const { summary, resultDir } = await runBenchmark({
        loaded,
        adapter,
        trackId: opts.track,
        resultsRoot,
        metabenchVersion: VERSION,
        rebenchReference: opts.rebenchReference === true,
        repeat,
        docker: opts.docker !== false,
      });

      console.error(`[metabench] summary written to ${resultDir}/summary.json`);
      const c = summary.correctness;
      const p = summary.performance;
      const rc = summary.run_cost;
      console.error(
        `  correctness: ${c.pass_rate.mean.toFixed(3)} (all-passed ${c.all_passed_count}/${summary.repeats})`,
      );
      console.error(
        `  perf:        agent=${p.agent_hashes_per_second.mean.toFixed(1)}±${p.agent_hashes_per_second.stddev.toFixed(1)} H/s ` +
          `reference=${p.reference_hashes_per_second.mean.toFixed(1)} H/s ` +
          `ratio=${p.throughput_ratio.mean.toFixed(3)}±${p.throughput_ratio.stddev.toFixed(3)}`,
      );
      console.error(
        `  cost:        $${rc.cost_usd.mean.toFixed(4)}±${rc.cost_usd.stddev.toFixed(4)} ` +
          `${Math.round(rc.tokens_in.mean)} in / ${Math.round(rc.tokens_out.mean)} out ` +
          `${rc.wall_clock_seconds.mean.toFixed(1)}±${rc.wall_clock_seconds.stddev.toFixed(1)}s`,
      );
      console.log(JSON.stringify(summary, null, 2));
    });

  program
    .command("report")
    .description("Aggregate per-run summaries into a cross-harness report")
    .argument("<paths...>", "Paths to scan for summary.json files (e.g., results/)")
    .option("--out <dir>", "Output directory for report.json + report.md", ".")
    .action(async (paths, opts) => {
      const entries = await loadSummaries(paths.map((p: string) => resolve(p)));
      const report = buildReport(entries);
      const markdown = renderMarkdown(report);
      const outDir = resolve(opts.out);
      await writeReport(outDir, report, markdown);
      console.error(`[metabench] wrote ${outDir}/report.json and ${outDir}/report.md`);
      console.log(markdown);
    });

  program
    .command("refresh-fixtures")
    .description("Re-copy parity fixtures from a local CoinGen checkout")
    .requiredOption("--coingen <path>", "Path to local CoinGen repo")
    .option("--suite <name>", "Suite to refresh", "coingen")
    .option("--benchmarks-dir <path>", "Benchmarks root directory")
    .action(async (opts) => {
      const benchmarksRoot = opts.benchmarksDir
        ? resolve(opts.benchmarksDir)
        : await findBenchmarksRoot(process.cwd());
      const result = await refreshFixtures({
        benchmarksRoot,
        suite: opts.suite,
        coingenPath: resolve(opts.coingen),
      });
      console.error(`[metabench] copied parity fixtures into ${result.suiteFile}`);
    });

  program
    .command("validate")
    .description("Sanity-check a benchmark manifest, workspace, reference, and scripts")
    .argument("[slug]", 'Benchmark "suite/task" (default: validate all)')
    .option("--benchmarks-dir <path>", "Benchmarks root directory")
    .option("--deep", "Run task-quality audit checks in addition to basic validation")
    .option("--audit-out <path>", "Write a structured deep audit JSON report")
    .action(async (slug, opts) => {
      const benchmarksRoot = opts.benchmarksDir
        ? resolve(opts.benchmarksDir)
        : await findBenchmarksRoot(process.cwd());
      const benchmarks = await discoverBenchmarks(benchmarksRoot);
      const targets = slug
        ? benchmarks.filter((b) => `${b.suite}/${b.task}` === slug)
        : benchmarks;
      if (targets.length === 0) {
        console.error(`No benchmarks matched ${slug ?? "(all)"}`);
        process.exitCode = 1;
        return;
      }
      const deep = opts.deep === true || !!opts.auditOut;
      const audits: BenchmarkAudit[] = [];
      let hadError = false;
      for (const b of targets) {
        const result = await validateBenchmark(b.manifestPath, { deep });
        const tag = result.ok ? "OK" : "FAIL";
        console.log(`[${tag}] ${b.suite}/${b.task}`);
        for (const issue of result.issues) {
          console.log(`  ${issue.level}: ${issue.message}`);
        }
        if (result.audit) {
          audits.push(result.audit);
          for (const finding of result.audit.findings) {
            if (finding.level === "pass" || finding.code.startsWith("baseline.")) continue;
            const track = finding.track ? ` track=${finding.track}` : "";
            const path = finding.path ? ` path=${finding.path}` : "";
            console.log(`  audit ${finding.level}: [${finding.code}]${track}${path} ${finding.message}`);
          }
        }
        if (!result.ok) hadError = true;
      }
      if (opts.auditOut) {
        const outPath = resolve(opts.auditOut);
        await mkdir(dirname(outPath), { recursive: true });
        await writeFile(outPath, `${JSON.stringify(buildAuditReport(audits), null, 2)}\n`, "utf8");
        console.error(`[metabench] wrote ${outPath}`);
      }
      if (hadError) process.exitCode = 1;
    });

  program
    .command("list")
    .description("List available benchmarks and adapters")
    .option("--benchmarks-dir <path>", "Benchmarks root directory")
    .action(async (opts) => {
      const benchmarksRoot = opts.benchmarksDir
        ? resolve(opts.benchmarksDir)
        : await findBenchmarksRoot(process.cwd());
      const benchmarks = await discoverBenchmarks(benchmarksRoot);
      console.log("Benchmarks:");
      for (const b of benchmarks) {
        console.log(`  ${b.suite}/${b.task}`);
      }
      console.log("\nAdapters:");
      for (const name of listAdapters()) {
        console.log(`  ${name}`);
      }
    });

  await program.parseAsync(argv);
}

// Auto-invoke when this file is the entry point (e.g., under `bun build --compile`).
declare const Bun: unknown | undefined;
if (typeof Bun !== "undefined" && import.meta && (import.meta as { main?: boolean }).main) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
