import { Command } from "commander";
import { spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { getAdapter, listAdapters } from "./adapters/registry.js";
import {
  createUserHarnessProfile,
  detectLocalHarnessSources,
  listUserHarnessesSync,
  readJsonConfigOption,
  userHarnessesDirs,
  type UserHarnessType,
} from "./adapters/user-harness.js";
import { discoverBenchmarks, findBenchmarkRoots, resolveBenchmark } from "./benchmarks/discovery.js";
import { refreshFixtures } from "./benchmarks/refresh-fixtures.js";
import { buildAuditReport, validateBenchmark, type BenchmarkAudit } from "./benchmarks/validate.js";
import {
  buildReport,
  loadReportSources,
  renderViewerHtml,
  renderMarkdown,
  writeReport,
  type ReportEntry,
} from "./results/report.js";
import type { RunSummary } from "./results/aggregate.js";
import { runBenchmark } from "./runner/orchestrator.js";
import { loadDotenv } from "./util/dotenv.js";
import { expandHome } from "./util/metabench-paths.js";

const VERSION = "0.1.0";

function collectOption(value: string, previous: string[]): string[] {
  previous.push(value);
  return previous;
}

function optionValues(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String).filter(Boolean);
  if (typeof value === "string" && value.length > 0) return [value];
  return [];
}

function entryForSummary(summary: RunSummary, source: string): ReportEntry {
  return {
    suite: summary.benchmark.suite,
    task: summary.benchmark.task,
    harness: summary.harness.name,
    model: summary.harness.model ?? "<unknown>",
    summary,
    source,
  };
}

function logSummary(summary: RunSummary): void {
  const c = summary.correctness;
  const rc = summary.run_cost;
  const score = c.score.n > 0 ? ` score=${c.score.mean.toFixed(3)}` : "";
  console.error(
    `  completion:  ${c.completion.mean.toFixed(1)}% correctness=${c.pass_rate.mean.toFixed(3)}${score} ` +
      `(all-passed ${c.all_passed_count}/${summary.repeats})`,
  );
  console.error(
    `  cost:        $${rc.cost_usd.mean.toFixed(4)}±${rc.cost_usd.stddev.toFixed(4)} ` +
      `${Math.round(rc.tokens_in.mean)} in / ${Math.round(rc.tokens_out.mean)} out ` +
      `${rc.wall_clock_seconds.mean.toFixed(1)}±${rc.wall_clock_seconds.stddev.toFixed(1)}s`,
  );
}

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
    .version(VERSION)
    .option(
      "--root-dir <path>",
      "Metabench home directory used for harness + benchmark discovery (overrides ./.metabench and ~/.metabench)",
    )
    .hook("preAction", (thisCommand) => {
      const rootDir = (thisCommand.opts().rootDir as string | undefined)?.trim();
      if (rootDir) {
        // Alias for METABENCH_HOME so all discovery (harnesses + benchmarks) picks it up.
        process.env.METABENCH_HOME = resolve(expandHome(rootDir));
      }
    });

  program
    .command("run")
    .description("Run benchmarks against harnesses")
    .option("--harness <name>", "Harness adapter name (repeatable; --all defaults to every adapter)", collectOption, [])
    .option("--benchmark <slug>", 'Benchmark slug as "suite/task" (repeatable; --all defaults to every benchmark)', collectOption, [])
    .option("--all", "Run every selected harness against every selected benchmark")
    .option("--instruction <id>", "Instruction id (default: first enabled instruction)")
    .option("--model <model>", "Model alias to pass to the adapter")
    .option("--repeat <n>", "Number of agent runs to execute (default 3)", (v) => parseInt(v, 10), 3)
    .option("--results-dir <path>", "Results output directory", "results")
    .option("--report-dir <path>", "Output directory for the matrix report (default: <results-dir>/report)")
    .option("--benchmarks-dir <path>", "Benchmarks root directory")
    .option("--rebench-reference", "Deprecated no-op: reference scoring has been removed")
    .action(async (opts) => {
      const benchmarkRoots = opts.benchmarksDir
        ? [resolve(opts.benchmarksDir)]
        : await findBenchmarkRoots(process.cwd());
      const resultsRoot = resolve(opts.resultsDir);
      const repeat = Math.max(1, opts.repeat ?? 3);
      const harnesses = optionValues(opts.harness);
      const benchmarkSlugs = optionValues(opts.benchmark);
      const matrixMode = opts.all === true || harnesses.length > 1 || benchmarkSlugs.length > 1;

      if (!matrixMode) {
        if (harnesses.length !== 1 || benchmarkSlugs.length !== 1) {
          console.error('[metabench] run requires --harness and --benchmark, or pass --all for matrix mode');
          process.exitCode = 1;
          return;
        }
        const loaded = await resolveBenchmark(benchmarkRoots, benchmarkSlugs[0]!);
        const adapter = getAdapter(harnesses[0]!, { model: opts.model });

        console.error(
          `[metabench] harness=${adapter.name} benchmark=${loaded.manifest.suite}/${loaded.manifest.task} repeat=${repeat} docker=true`,
        );
        const { summary, resultDir } = await runBenchmark({
          loaded,
          adapter,
          instructionId: opts.instruction,
          resultsRoot,
          metabenchVersion: VERSION,
          rebenchReference: opts.rebenchReference === true,
          repeat,
        });

        console.error(`[metabench] summary written to ${resultDir}/summary.json`);
        logSummary(summary);
        console.log(JSON.stringify(summary, null, 2));
        return;
      }

      const selectedHarnesses = harnesses.length > 0 ? harnesses : listAdapters();
      const selectedBenchmarks =
        benchmarkSlugs.length > 0
          ? benchmarkSlugs
          : (await discoverBenchmarks(benchmarkRoots)).map((b) => `${b.suite}/${b.task}`);
      const entries: ReportEntry[] = [];
      const failures: { harness: string; benchmark: string; error: string }[] = [];

      console.error(
        `[metabench] matrix: ${selectedHarnesses.length} harness(es) × ${selectedBenchmarks.length} benchmark(s), repeat=${repeat}`,
      );
      for (const benchmark of selectedBenchmarks) {
        const loaded = await resolveBenchmark(benchmarkRoots, benchmark);
        for (const harness of selectedHarnesses) {
          const adapter = getAdapter(harness, { model: opts.model });
          console.error(
            `[metabench] matrix run: harness=${adapter.name} benchmark=${loaded.manifest.suite}/${loaded.manifest.task} docker=true`,
          );
          try {
            const { summary, resultDir } = await runBenchmark({
              loaded,
              adapter,
              instructionId: opts.instruction,
              resultsRoot,
              metabenchVersion: VERSION,
              rebenchReference: opts.rebenchReference === true,
              repeat,
            });
            entries.push(entryForSummary(summary, `${resultDir}/summary.json`));
            logSummary(summary);
          } catch (err) {
            const error = err instanceof Error ? err.message : String(err);
            failures.push({ harness, benchmark, error });
            console.error(`[metabench] matrix run failed: harness=${harness} benchmark=${benchmark}: ${error}`);
          }
        }
      }

      const report = buildReport(entries);
      const markdown = renderMarkdown(report);
      const outDir = resolve(opts.reportDir ?? join(resultsRoot, "report"));
      await writeReport(outDir, report, markdown);
      console.error(`[metabench] matrix report written to ${outDir}/report.json and ${outDir}/report.md`);
      if (failures.length > 0) {
        console.error(`[metabench] matrix completed with ${failures.length} failed combination(s)`);
        process.exitCode = 1;
      }
      console.log(markdown);
    });

  program
    .command("report")
    .description("Aggregate per-run summaries into a cross-harness report")
    .argument("<paths...>", "Paths to scan for summary.json files, or direct report.json files")
    .option("--out <dir>", "Output directory for report.json, report.md, and report.html (the viewer)", ".")
    .action(async (paths, opts) => {
      const entries = await loadReportSources(paths.map((p: string) => resolve(p)));
      const report = buildReport(entries);
      const markdown = renderMarkdown(report);
      const viewer = renderViewerHtml();
      const outDir = resolve(opts.out);
      await writeReport(outDir, report, markdown, { html: viewer });
      console.error(`[metabench] wrote ${outDir}/report.json, ${outDir}/report.md, ${outDir}/report.html`);
      console.log(markdown);
    });

  program
    .command("view-report")
    .description("Render a static HTML report viewer that loads report.json client-side")
    .argument("<paths...>", "Paths to summary roots, summary.json files, or report.json files")
    .option("--out <file>", "Output HTML file", "report.html")
    .option("--open", "Open the rendered HTML file in the default browser")
    .action(async (paths, opts) => {
      const entries = await loadReportSources(paths.map((p: string) => resolve(p)));
      const report = buildReport(entries);
      const viewer = renderViewerHtml();
      const outPath = resolve(opts.out);
      const outDir = dirname(outPath);
      await mkdir(outDir, { recursive: true });
      await writeFile(join(outDir, "report.json"), JSON.stringify(report, null, 2) + "\n", "utf8");
      await writeFile(outPath, viewer, "utf8");
      console.error(`[metabench] wrote ${outPath} (loads ${join(outDir, "report.json")} client-side)`);
      if (opts.open === true) openFile(outPath);
      console.log(outPath);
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
        : (await findBenchmarkRoots(process.cwd()))[0]!;
      const result = await refreshFixtures({
        benchmarksRoot,
        suite: opts.suite,
        coingenPath: resolve(opts.coingen),
      });
      console.error(`[metabench] copied parity fixtures into ${result.suiteFile}`);
    });

  program
    .command("harness")
    .description("Manage user-defined harness profiles in ./.metabench/harnesses and ~/.metabench/harnesses")
    .option("--create [name]", "Create a user harness profile")
    .option("--type <type>", "Base harness type: claude-code, codex, or opencode")
    .option("--from-local [path]", "Copy a local .claude/.codex/opencode config folder into the profile")
    .option("--from-dir [path]", "Alias for --from-local")
    .option("--model <model>", "Default model for the profile")
    .option("--skill <path>", "Add a SKILL.md directory to the profile", collectOption, [])
    .option("--plugin <selector>", "Add a plugin selector/module to the profile", collectOption, [])
    .option("--marketplace <source>", "Add a plugin marketplace source", collectOption, [])
    .option("--config <json-or-path>", "Adapter config JSON object or path")
    .option("--agent <name>", "Default opencode agent")
    .option("--extra-arg <arg>", "Extra CLI arg to pass to the harness", collectOption, [])
    .option("--claude-md <path>", "Copy a CLAUDE.md file into the profile")
    .option("--agents-md <path>", "Copy an AGENTS.md file into the profile")
    .option("--force", "Replace an existing profile with the same name")
    .option("--overwrite", "Alias for --force")
    .option("--list", "List user harness profiles")
    .option("--show <name>", "Print a user harness manifest")
    .action(async (opts) => {
      if (opts.list) {
        const profiles = listUserHarnessesSync();
        if (profiles.length === 0) {
          console.log(`No user harness profiles found in ${userHarnessesDirs().join(", ")}`);
          return;
        }
        for (const p of profiles) {
          const model = p.manifest.model ? ` model=${p.manifest.model}` : "";
          console.log(`${p.manifest.name}\t${p.manifest.type}${model}\t${p.profileDir}`);
        }
        return;
      }

      if (opts.show) {
        const profile = listUserHarnessesSync().find((p) => p.manifest.name === opts.show);
        if (!profile) {
          console.error(`[metabench] user harness "${opts.show}" not found`);
          process.exitCode = 1;
          return;
        }
        console.log(JSON.stringify(profile.manifest, null, 2));
        return;
      }

      if (opts.create !== undefined) {
        const type = parseHarnessType(opts.type);
        const rawFromLocal = opts.fromDir !== undefined ? opts.fromDir : opts.fromLocal;
        const fromLocal = rawFromLocal === undefined ? undefined : rawFromLocal === true ? true : String(rawFromLocal);
        const force = opts.force === true || opts.overwrite === true;
        const config = opts.config ? await readJsonConfigOption(String(opts.config)) : undefined;
        if (opts.create === true && fromLocal === true && !type) {
          const detected = detectLocalHarnessSources();
          if (detected.length === 0) {
            console.error("[metabench] found no local .claude, .codex, or opencode config folders");
            process.exitCode = 1;
            return;
          }
          const profiles = [];
          for (const source of detected) {
            const profile = await createUserHarnessProfile({
              name: source.defaultName,
              type: source.type,
              fromLocal: source.path,
              ...(opts.model ? { model: String(opts.model) } : {}),
              skills: opts.skill,
              plugins: opts.plugin,
              marketplaces: opts.marketplace,
              ...(config ? { config } : {}),
              ...(opts.agent ? { agent: String(opts.agent) } : {}),
              extraArgs: opts.extraArg,
              ...(opts.claudeMd ? { claudeMd: String(opts.claudeMd) } : {}),
              ...(opts.agentsMd ? { agentsMd: String(opts.agentsMd) } : {}),
              force,
            });
            profiles.push(profile);
            console.error(`[metabench] wrote ${profile.manifestPath}`);
          }
          console.log(JSON.stringify(profiles.map((p) => p.manifest), null, 2));
          return;
        }
        const inferredType = type ?? inferHarnessTypeFromLocalArg(fromLocal);
        const fallbackName = inferredType ? `${inferredType}-local` : undefined;
        const name = typeof opts.create === "string" ? opts.create : fallbackName;
        if (!name) {
          console.error(
            "[metabench] --create needs a name unless --type is provided or --from-dir/--from-local points at .claude/.codex/opencode",
          );
          process.exitCode = 1;
          return;
        }
        const profile = await createUserHarnessProfile({
          name,
          ...(type ? { type } : {}),
          ...(fromLocal !== undefined ? { fromLocal } : {}),
          ...(opts.model ? { model: String(opts.model) } : {}),
          skills: opts.skill,
          plugins: opts.plugin,
          marketplaces: opts.marketplace,
          ...(config ? { config } : {}),
          ...(opts.agent ? { agent: String(opts.agent) } : {}),
          extraArgs: opts.extraArg,
          ...(opts.claudeMd ? { claudeMd: String(opts.claudeMd) } : {}),
          ...(opts.agentsMd ? { agentsMd: String(opts.agentsMd) } : {}),
          force,
        });
        console.error(`[metabench] wrote ${profile.manifestPath}`);
        console.log(JSON.stringify(profile.manifest, null, 2));
        return;
      }

      console.log("User harness profiles:");
      for (const p of listUserHarnessesSync()) console.log(`  ${p.manifest.name} (${p.manifest.type})`);
    });

  program
    .command("benchmark")
    .description("List available benchmarks")
    .action(async () => {
      const benchmarkRoots = await findBenchmarkRoots(process.cwd());
      const benchmarks = await discoverBenchmarks(benchmarkRoots);
      if (benchmarks.length === 0) {
        console.log("No benchmarks found");
        return;
      }
      for (const b of benchmarks) {
        console.log(`${b.suite}/${b.task}`);
      }
    });

  program
    .command("validate")
    .description("Sanity-check a benchmark manifest, workspace, judge, and scripts")
    .argument("[slug]", 'Benchmark "suite/task" (default: validate all)')
    .option("--benchmarks-dir <path>", "Benchmarks root directory")
    .option("--deep", "Run task-quality audit checks in addition to basic validation")
    .option("--audit-out <path>", "Write a structured deep audit JSON report")
    .action(async (slug, opts) => {
      const benchmarkRoots = opts.benchmarksDir
        ? [resolve(opts.benchmarksDir)]
        : await findBenchmarkRoots(process.cwd());
      const benchmarks = await discoverBenchmarks(benchmarkRoots);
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
            const instruction = finding.instruction ? ` instruction=${finding.instruction}` : "";
            const path = finding.path ? ` path=${finding.path}` : "";
            console.log(`  audit ${finding.level}: [${finding.code}]${instruction}${path} ${finding.message}`);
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
      const benchmarkRoots = opts.benchmarksDir
        ? [resolve(opts.benchmarksDir)]
        : await findBenchmarkRoots(process.cwd());
      const benchmarks = await discoverBenchmarks(benchmarkRoots);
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

function parseHarnessType(value: unknown): UserHarnessType | undefined {
  if (value === undefined) return undefined;
  if (value === "claude-code" || value === "codex" || value === "opencode") return value;
  throw new Error(`[metabench] unsupported harness type "${String(value)}"`);
}

function inferHarnessTypeFromLocalArg(value: string | true | undefined): UserHarnessType | undefined {
  if (typeof value !== "string") return undefined;
  const base = value.replace(/[\\/]+$/, "").split(/[\\/]/).pop();
  if (base === ".claude" || base === "claude") return "claude-code";
  if (base === ".codex" || base === "codex") return "codex";
  if (base === "opencode") return "opencode";
  return undefined;
}

function openFile(path: string): void {
  const command = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", "", path] : [path];
  const child = spawn(command, args, { detached: true, stdio: "ignore" });
  child.unref();
}

// Auto-invoke when this file is the entry point (e.g., under `bun build --compile`).
declare const Bun: unknown | undefined;
if (typeof Bun !== "undefined" && import.meta && (import.meta as { main?: boolean }).main) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
