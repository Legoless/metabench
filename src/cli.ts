import { Command } from "commander";
import { mkdir, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { getAdapter, listAdapters } from "./adapters/registry.js";
import {
  createUserHarnessProfile,
  detectLocalHarnessSources,
  listUserHarnessesSync,
  loadUserHarnessSync,
  readJsonConfigOption,
  resolveProfilePath,
  userHarnessesDirs,
  userHarnessHomeDir,
  type LoadedUserHarness,
  type UserHarnessType,
} from "./adapters/user-harness.js";
import { discoverBenchmarks, findBenchmarkRoots, resolveBenchmark } from "./benchmarks/discovery.js";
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

async function listBenchmarkSlugs(benchmarksDir?: string): Promise<void> {
  const benchmarkRoots = benchmarksDir ? [resolve(benchmarksDir)] : await findBenchmarkRoots(process.cwd());
  const benchmarks = await discoverBenchmarks(benchmarkRoots);
  if (benchmarks.length === 0) {
    console.log("No benchmarks found");
    return;
  }
  for (const b of benchmarks) {
    console.log(`${b.suite}/${b.task}`);
  }
}

function listHarnessProfiles(): void {
  const profiles = listUserHarnessesSync();
  if (profiles.length === 0) {
    console.log(`No user harness profiles found in ${userHarnessesDirs().join(", ")}`);
    return;
  }
  for (const p of profiles) {
    const model = p.manifest.model ? ` model=${p.manifest.model}` : "";
    console.log(`${p.manifest.name}\t${p.manifest.type}${model}\t${p.profileDir}`);
  }
}

async function validateBenchmarkCommand(slug: string | undefined, opts: Record<string, unknown>): Promise<void> {
  const benchmarksDir = typeof opts.benchmarksDir === "string" ? opts.benchmarksDir : undefined;
  const benchmarkRoots = benchmarksDir ? [resolve(benchmarksDir)] : await findBenchmarkRoots(process.cwd());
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
    const outPath = resolve(String(opts.auditOut));
    await mkdir(dirname(outPath), { recursive: true });
    await writeFile(outPath, `${JSON.stringify(buildAuditReport(audits), null, 2)}\n`, "utf8");
    console.error(`[metabench] wrote ${outPath}`);
  }
  if (hadError) process.exitCode = 1;
}

async function validateHarnessCommand(name?: string): Promise<void> {
  let targets: Array<LoadedUserHarness | undefined>;
  try {
    targets = name ? [loadUserHarnessSync(name)] : listUserHarnessesSync();
  } catch (err) {
    console.log(`[FAIL] ${name ?? "harness profiles"}`);
    console.log(`  error: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
    return;
  }
  if (name && !targets[0]) {
    console.error(`[metabench] user harness "${name}" not found`);
    process.exitCode = 1;
    return;
  }
  if (!name && targets.length === 0) {
    console.log(`No user harness profiles found in ${userHarnessesDirs().join(", ")}`);
    return;
  }

  let hadError = false;
  for (const profile of targets) {
    if (!profile) continue;
    const issues = await validateHarnessProfile(profile);
    const tag = issues.length === 0 ? "OK" : "FAIL";
    console.log(`[${tag}] ${profile.manifest.name}`);
    for (const issue of issues) console.log(`  error: ${issue}`);
    if (issues.length > 0) hadError = true;
  }
  if (hadError) process.exitCode = 1;
}

async function validateHarnessProfile(profile: LoadedUserHarness): Promise<string[]> {
  const issues: string[] = [];
  const addMissingDir = async (label: string, path: string | undefined): Promise<void> => {
    if (!path) return;
    const abs = resolveProfilePath(profile.profileDir, path);
    if (!(await isDirectory(abs))) issues.push(`${label} is not a directory: ${path}`);
  };
  const addMissingFile = async (label: string, path: string | undefined): Promise<void> => {
    if (!path) return;
    const abs = resolveProfilePath(profile.profileDir, path);
    if (!(await isFile(abs))) issues.push(`${label} is not a file: ${path}`);
  };

  await addMissingDir("homeDir", userHarnessHomeDir(profile.manifest));
  const instructions = profile.manifest.instructions ?? profile.manifest.resources?.instructions;
  await addMissingFile("instructions.claudeMd", instructions?.claudeMd);
  await addMissingFile("instructions.agentsMd", instructions?.agentsMd);
  for (const file of profile.manifest.resources?.files ?? []) {
    const abs = resolveProfilePath(profile.profileDir, file);
    if (!(await exists(abs))) issues.push(`resources.files entry does not exist: ${file}`);
  }
  return issues;
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

export async function main(argv: string[] = process.argv): Promise<void> {
  // Load harness auth + config from a local .env (cwd, or METABENCH_ENV_FILE)
  // before anything reads process.env. Shell-exported vars win; .env fills the
  // rest. Done first so every command and adapter sees the values.
  loadDotenv({ file: process.env.METABENCH_ENV_FILE });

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

  const harnessCommand = program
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
    .option("--show <name>", "Print a user harness manifest")
    .action(async (opts) => {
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

      harnessCommand.outputHelp();
      process.exitCode = 1;
    });

  harnessCommand
    .command("list")
    .description("List user harness profiles")
    .action(() => {
      listHarnessProfiles();
    });

  harnessCommand
    .command("validate")
    .description("Validate user harness profiles")
    .argument("[name]", "User harness profile name (default: validate all)")
    .action(async (name) => {
      await validateHarnessCommand(name);
    });

  const benchmarkCommand = program
    .command("benchmark")
    .description("Manage benchmarks")
    .action(() => {
      benchmarkCommand.outputHelp();
      process.exitCode = 1;
    });

  benchmarkCommand
    .command("list")
    .description("List available benchmarks")
    .option("--benchmarks-dir <path>", "Benchmarks root directory")
    .action(async (opts) => {
      await listBenchmarkSlugs(opts.benchmarksDir);
    });

  benchmarkCommand
    .command("validate")
    .description("Sanity-check a benchmark manifest, workspace, judge, and scripts")
    .argument("[slug]", 'Benchmark "suite/task" (default: validate all)')
    .option("--benchmarks-dir <path>", "Benchmarks root directory")
    .option("--deep", "Run task-quality audit checks in addition to basic validation")
    .option("--audit-out <path>", "Write a structured deep audit JSON report")
    .action(async (slug, opts) => {
      await validateBenchmarkCommand(slug, opts);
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

// Auto-invoke when this file is the entry point (e.g., under `bun build --compile`).
declare const Bun: unknown | undefined;
if (typeof Bun !== "undefined" && import.meta && (import.meta as { main?: boolean }).main) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
