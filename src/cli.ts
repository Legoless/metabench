import { Command } from "commander";
import { spawn } from "node:child_process";
import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { cp, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { getAdapter, listAdapters, modelFromEnv, registerAdapter } from "./adapters/registry.js";
import { customDockerfileLayersOnBaseImage } from "./adapters/harness-images.js";
import { smokeTestCustomHarness } from "./adapters/harness-smoke.js";
import {
  builtInHarnessesDir,
  createUserHarnessProfile,
  harnessesDirs,
  isHarnessType,
  listHarnessProfilesSync,
  loadHarnessProfileSync,
  readJsonConfigOption,
  resolveProfilePath,
  type LoadedUserHarness,
  type UserHarnessType,
} from "./adapters/user-harness.js";
import {
  builtInBenchmarksRoot,
  discoverBenchmarks,
  findBenchmarkRoots,
  resolveBenchmark,
  type DiscoveredBenchmark,
} from "./benchmarks/discovery.js";
import { buildBenchmarkViewer, planViewerAssetResponse } from "./benchmarks/viewer.js";
import { buildAuditReport, validateBenchmark, type BenchmarkAudit } from "./benchmarks/validate.js";
import {
  compareConsumption,
  parseConsumptionWindow,
} from "./results/consumption.js";
import {
  recordHarnessConsumptionAfterRun,
  recordSupportedHarnessSnapshots,
  resolveSnapshotDir,
  resolveSnapshotPeriod,
  type RecordedSupportedHarnessSnapshots,
} from "./results/snapshot.js";
import type { RunArtifact, RunResult } from "./results/schema.js";
import {
  buildConsumptionPlan,
  parsePlanStart,
  readPlan,
  writePlan,
  type ConsumptionPlan,
  type PlanDraftCell,
} from "./results/plan.js";
import {
  buildReport,
  deriveEntries,
  isPreservedWorkspace,
  loadReportSources,
  renderViewerHtml,
  writeReport,
} from "./results/report.js";
import type { RunSummary } from "./results/aggregate.js";
import { loadPricingTable } from "./results/pricing-file.js";
import { cleanupMode, releaseTrackedImages, removeOwnContainersSync, removeTrackedImages } from "./runner/cleanup.js";
import { ensureDockerAvailable, recoverStaleDockerArtifacts, removeImage } from "./runner/docker.js";
import { RunAbortedError, assertResultsOutsideBenchmark, gradeDeferredResults, runBenchmark } from "./runner/orchestrator.js";
import { registerCloudCommands } from "./cloud/cli.js";
import { killDetachedChildrenSync } from "./util/exec.js";
import {
  heading,
  renderHarnessConsumptionReports,
  renderKeyValues,
  renderMessage,
  renderReportSummary,
  renderRunSummary,
  renderTable,
  statusLabel,
} from "./util/cli-renderer.js";
import { loadDotenv } from "./util/dotenv.js";
import {
  builtInSkillsRoot,
  expandHome,
  projectMetabenchHome,
  userHome,
  userMetabenchHome,
} from "./util/metabench-paths.js";

const VERSION = "0.1.0";

// Opt-in hook: the "echo" harness (a trusted, no-cost stub adapter that copies a
// benchmark's judge/reference solution) proves a judge can award 1.0 without a
// real agent. It ships with the package but is registered only when this env var
// is set, so it never appears as a default user-facing harness.
if (process.env.METABENCH_TEST_ECHO_ADAPTER === "1") {
  const { EchoAdapter } = await import("./adapters/echo.js");
  registerAdapter("echo", () => new EchoAdapter());
}

interface BenchmarkValidationTarget {
  slug: string;
  ok: boolean;
  issues: Awaited<ReturnType<typeof validateBenchmark>>["issues"];
  audit?: BenchmarkAudit;
}

interface BenchmarkValidationOutput {
  ok: boolean;
  targets: BenchmarkValidationTarget[];
  audit_report?: ReturnType<typeof buildAuditReport>;
  error?: string;
}

type ProfileLocationType = "Built-in" | "Project" | "User";

interface BenchmarkListRecord {
  benchmark: string;
  type: ProfileLocationType;
}

interface SkillInstallOutput {
  ok: true;
  skill: string;
  source: string;
  dest: string;
}

// The authoring skills installed by `metabench <group> install-skill`. Both live in
// the bundled top-level `skills/` dir (see builtInSkillsRoot).
const BENCHMARK_SKILL = "create-benchmark";
const HARNESS_SKILLS = ["create-custom-harness", "create-harness-config"];

interface HarnessProfileRecord {
  name: string;
  cli: UserHarnessType;
  type: ProfileLocationType;
  model?: string;
  profileDir: string;
}

interface HarnessValidationProfile {
  name: string;
  ok: boolean;
  issues: string[];
}

interface HarnessValidationOutput {
  ok: boolean;
  profiles: HarnessValidationProfile[];
  error?: string;
}

interface HarnessRemoveOutput {
  ok: true;
  removed: HarnessProfileRecord;
}

interface CliErrorOutput {
  ok: false;
  error: string;
  command?: string;
}

interface CliTextOutput {
  ok: true;
  output: string;
}

interface MatrixRunFailure {
  harness: string;
  benchmark: string;
  error: string;
}

interface MatrixRunFailureOutput {
  ok: false;
  error: string;
  report: ReturnType<typeof buildReport>;
  failures: MatrixRunFailure[];
}

// Repeats per cell. Bounded so a typo cannot silently commit to hundreds of
// paid agent runs.
export function parseRepeats(raw: unknown): number | undefined {
  if (raw === undefined) return 1;
  const value = Number(String(raw).trim());
  if (!Number.isInteger(value) || value < 1 || value > 100) return undefined;
  return value;
}

function collectOption(value: string, previous: string[]): string[] {
  previous.push(value);
  return previous;
}

function optionValues(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String).filter(Boolean);
  if (typeof value === "string" && value.length > 0) return [value];
  return [];
}

function printJson(value: unknown): void {
  console.log(JSON.stringify(value, null, 2));
}

function printJsonError(error: string, command?: string): void {
  printJson({
    ok: false,
    error: cliErrorMessage(error),
    ...(command ? { command } : {}),
  } satisfies CliErrorOutput);
}

// Many thrown messages already carry the "[metabench] " prefix that
// renderMessage adds; strip it once here instead of at every throw site.
function cliErrorMessage(message: string): string {
  return message.replace(/^\[metabench\] /, "");
}

export function handleFatalError(err: unknown, argv: string[] = process.argv): void {
  const message = cliErrorMessage(err instanceof Error ? err.message : String(err));
  if (argv.includes("--json")) {
    printJsonError(message);
  } else {
    console.error(renderMessage(message, "error"));
  }
  process.exit(1);
}

function failCommand(rawMessage: string, json: boolean, command?: string): void {
  const message = cliErrorMessage(rawMessage);
  if (json) {
    printJsonError(message, command);
  } else {
    console.error(renderMessage(message, "error"));
  }
  process.exitCode = 1;
}

function logSummary(summary: RunSummary): void {
  console.error(renderRunSummary(summary));
}

function logMessage(message: string, tone: "info" | "success" | "warning" | "error" = "info"): void {
  console.error(renderMessage(message, tone));
}

// DNS-rebinding guard for the local viewers: answer only requests addressed to
// the loopback host:port the server bound; anything else gets 421.
function rejectForeignHost(req: IncomingMessage, res: ServerResponse): boolean {
  const port = req.socket.localPort;
  const host = req.headers.host?.toLowerCase();
  if (port && (host === `127.0.0.1:${port}` || host === `localhost:${port}`)) return false;
  res.writeHead(421, {
    "content-type": "text/plain; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end("misdirected request\n");
  return true;
}

function openBrowser(url: string): void {
  const [command, args]: [string, string[]] =
    process.platform === "darwin"
      ? ["open", [url]]
      : process.platform === "win32"
        ? ["cmd.exe", ["/c", "start", "", url]]
        : ["xdg-open", [url]];
  const child = spawn(command, args, { detached: true, stdio: "ignore" });
  child.once("error", (err) => {
    logMessage(`could not open the browser: ${err.message}; open ${url}`, "warning");
  });
  child.unref();
}

async function listBenchmarkRecords(): Promise<BenchmarkListRecord[]> {
  const benchmarkRoots = await findBenchmarkRoots(process.cwd());
  const benchmarks = await discoverBenchmarks(benchmarkRoots);
  const builtInRoot = await builtInBenchmarksRoot();
  return benchmarks.map((benchmark) => benchmarkRecordFromDiscovered(benchmark, builtInRoot));
}

function benchmarkRecordFromDiscovered(
  benchmark: DiscoveredBenchmark,
  builtInRoot: string | undefined,
): BenchmarkListRecord {
  return {
    benchmark: `${benchmark.suite}/${benchmark.task}`,
    type: benchmarkRootType(benchmark.root, builtInRoot),
  };
}

function benchmarkRootType(root: string, builtInRoot: string | undefined): ProfileLocationType {
  if (builtInRoot && pathIsInside(root, builtInRoot)) return "Built-in";
  if (pathIsInside(root, join(userMetabenchHome(), "benchmarks"))) return "User";
  if (pathIsInside(root, join(projectMetabenchHome(), "benchmarks"))) return "Project";
  return "Project";
}

function listHarnessProfiles(): HarnessProfileRecord[] {
  const profiles = listHarnessProfilesSync();
  return profiles.map(profileRecordFromLoaded);
}

function profileRecordFromLoaded(profile: LoadedUserHarness): HarnessProfileRecord {
  return {
    name: profile.manifest.name,
    cli: profile.manifest.type,
    type: harnessProfileType(profile),
    ...(profile.manifest.model ? { model: profile.manifest.model } : {}),
    profileDir: profile.profileDir,
  };
}

function harnessProfileType(profile: LoadedUserHarness): ProfileLocationType {
  const builtInRoot = builtInHarnessesDir();
  if (builtInRoot && pathIsInside(profile.profileDir, builtInRoot)) return "Built-in";
  if (pathIsInside(profile.profileDir, join(userMetabenchHome(), "harnesses"))) return "User";
  if (pathIsInside(profile.profileDir, join(projectMetabenchHome(), "harnesses"))) return "Project";
  return "Project";
}

function pathIsInside(path: string, root: string): boolean {
  const rel = relative(resolve(root), resolve(path));
  return rel === "" || (rel.length > 0 && !rel.startsWith("..") && !isAbsolute(rel));
}

function renderHarnessProfileTable(profiles: HarnessProfileRecord[]): string {
  return renderTable(profiles, [
    { header: "Name", value: (profile) => profile.name },
    { header: "CLI", value: (profile) => profile.cli },
    { header: "Type", value: (profile) => profile.type },
    { header: "Model", value: (profile) => profile.model ?? "-" },
    { header: "Profile dir", value: (profile) => profile.profileDir },
  ]);
}

function renderHarnessManifest(profile: LoadedUserHarness): string {
  return renderKeyValues([
    { label: "profileDir", value: profile.profileDir },
    ...Object.entries(profile.manifest).map(([label, value]) => ({ label, value })),
  ]);
}

async function createHarnessCommand(
  name: string,
  opts: Record<string, unknown>,
  json: boolean,
): Promise<void> {
  const type = parseHarnessType(opts.type);
  if (!type) {
    failCommand("harness create requires --type", json, "harness create");
    return;
  }
  const force = opts.force === true || opts.overwrite === true;
  const config = opts.config ? await readJsonConfigOption(String(opts.config)) : undefined;
  const profileOpts = {
    ...(opts.model ? { model: String(opts.model) } : {}),
    skills: optionValues(opts.skill),
    plugins: optionValues(opts.plugin),
    marketplaces: optionValues(opts.marketplace),
    ...(config ? { config } : {}),
    ...(opts.agent ? { agent: String(opts.agent) } : {}),
    extraArgs: optionValues(opts.extraArg),
    force,
  };
  const profile = await createUserHarnessProfile({
    name,
    type,
    ...profileOpts,
  });
  if (json) {
    printJson(profile.manifest);
  } else {
    logMessage(`wrote ${profile.manifestPath}`, "success");
    console.log(heading("Created harness profile"));
    console.log(renderHarnessProfileTable([profileRecordFromLoaded(profile)]));
  }
}

async function removeHarnessCommand(name: string, json: boolean): Promise<void> {
  const profile = loadHarnessProfileSync(name);
  if (!profile) {
    failCommand(`harness profile "${name}" not found`, json, "harness remove");
    return;
  }

  const record = profileRecordFromLoaded(profile);
  if (record.type === "Built-in") {
    failCommand(`cannot remove built-in harness profile "${name}"`, json, "harness remove");
    return;
  }

  await rm(profile.profileDir, { recursive: true, force: true });
  if (json) {
    printJson({ ok: true, removed: record } satisfies HarnessRemoveOutput);
  } else {
    logMessage(`removed ${profile.profileDir}`, "success");
  }
}

async function validateBenchmarkCommand(
  slug: string | undefined,
  opts: Record<string, unknown>,
  json: boolean,
): Promise<void> {
  const benchmarkRoots = await findBenchmarkRoots(process.cwd());
  const benchmarks = await discoverBenchmarks(benchmarkRoots);
  const targets = slug
    ? benchmarks.filter((b) => `${b.suite}/${b.task}` === slug)
    : benchmarks;
  if (targets.length === 0) {
    const error = `No benchmarks matched ${slug ?? "(all)"}`;
    if (json) {
      printJson({ ok: false, targets: [], error } satisfies BenchmarkValidationOutput);
    } else {
      logMessage(error, "error");
    }
    process.exitCode = 1;
    return;
  }
  const deep = opts.deep === true || !!opts.auditOut;
  const build = opts.build === true;
  const audits: BenchmarkAudit[] = [];
  const outputTargets: BenchmarkValidationTarget[] = [];
  let hadError = false;
  for (const b of targets) {
    const result = await validateBenchmark(b.manifestPath, { deep, build });
    const slugLabel = `${b.suite}/${b.task}`;
    outputTargets.push({
      slug: slugLabel,
      ok: result.ok,
      issues: result.issues,
      ...(result.audit ? { audit: result.audit } : {}),
    });
    if (result.audit) {
      audits.push(result.audit);
    }
    if (!result.ok) hadError = true;
  }
  const auditReport = buildAuditReport(audits);
  if (opts.auditOut) {
    const outPath = resolve(String(opts.auditOut));
    await mkdir(dirname(outPath), { recursive: true });
    await writeFile(outPath, `${JSON.stringify(auditReport, null, 2)}\n`, "utf8");
    if (!json) logMessage(`wrote ${outPath}`, "success");
  }
  if (json) {
    printJson({
      ok: !hadError,
      targets: outputTargets,
      ...(audits.length > 0 || opts.auditOut ? { audit_report: auditReport } : {}),
    } satisfies BenchmarkValidationOutput);
  } else {
    console.log(
      renderTable(outputTargets, [
        { header: "Status", value: (target) => statusLabel(target.ok) },
        { header: "Benchmark", value: (target) => target.slug },
        { header: "Issues", value: (target) => target.issues.length, align: "right" },
      ]),
    );
    for (const target of outputTargets) {
      const auditFindings =
        target.audit?.findings.filter((finding) => finding.level !== "pass" && !finding.code.startsWith("baseline.")) ??
        [];
      if (target.issues.length === 0 && auditFindings.length === 0) continue;
      console.log("");
      console.log(`${statusLabel(target.ok)} ${target.slug}`);
      for (const issue of target.issues) {
        console.log(`  ${issue.level}: ${issue.message}`);
      }
      for (const finding of auditFindings) {
        const instruction = finding.instruction ? ` instruction=${finding.instruction}` : "";
        const path = finding.path ? ` path=${finding.path}` : "";
        console.log(`  audit ${finding.level}: [${finding.code}]${instruction}${path} ${finding.message}`);
      }
    }
  }
  if (hadError) process.exitCode = 1;
}

function skillsDestDir(opts: Record<string, unknown>): string {
  const dest = typeof opts.dest === "string" ? opts.dest.trim() : "";
  if (dest) return resolve(expandHome(dest));
  if (opts.project === true) return resolve(process.cwd(), ".claude", "skills");
  return join(userHome(), ".claude", "skills");
}

// JSON output is one SkillInstallOutput for a single skill, else an array.
async function installSkillCommand(
  skills: string[],
  commandLabel: string,
  opts: Record<string, unknown>,
  json: boolean,
): Promise<void> {
  for (const skill of skills) {
    const source = join(builtInSkillsRoot(), skill);
    if (!(await isDirectory(source))) {
      failCommand(`bundled skill "${skill}" not found at ${source}`, json, commandLabel);
      return;
    }
  }
  const destRoot = skillsDestDir(opts);
  await mkdir(destRoot, { recursive: true });
  const installed: SkillInstallOutput[] = [];
  for (const skill of skills) {
    const source = join(builtInSkillsRoot(), skill);
    const dest = join(destRoot, skill);
    await rm(dest, { recursive: true, force: true });
    await cp(source, dest, { recursive: true });
    installed.push({ ok: true, skill, source, dest });
    if (!json) logMessage(`installed ${skill} skill -> ${dest}`, "success");
  }
  if (json) printJson(installed.length === 1 ? installed[0] : installed);
}

async function validateHarnessCommand(name: string | undefined, json: boolean): Promise<void> {
  let targets: Array<LoadedUserHarness | undefined>;
  try {
    targets = name ? [loadHarnessProfileSync(name)] : listHarnessProfilesSync();
  } catch (err) {
    const issue = err instanceof Error ? err.message : String(err);
    const output = {
      ok: false,
      profiles: [{ name: name ?? "harness profiles", ok: false, issues: [issue] }],
    } satisfies HarnessValidationOutput;
    if (json) {
      printJson(output);
    } else {
      console.log(
        renderTable(output.profiles, [
          { header: "Status", value: (profile) => statusLabel(profile.ok) },
          { header: "Profile", value: (profile) => profile.name },
          { header: "Issues", value: (profile) => profile.issues.length, align: "right" },
        ]),
      );
      console.log("");
      console.log(`${statusLabel(false)} ${name ?? "harness profiles"}`);
      console.log(`  error: ${issue}`);
    }
    process.exitCode = 1;
    return;
  }
  if (name && !targets[0]) {
    const error = `harness profile "${name}" not found`;
    if (json) {
      printJson({ ok: false, profiles: [], error } satisfies HarnessValidationOutput);
    } else {
      logMessage(error, "error");
    }
    process.exitCode = 1;
    return;
  }
  if (!name && targets.length === 0) {
    if (json) {
      printJson({ ok: true, profiles: [] } satisfies HarnessValidationOutput);
    } else {
      console.log(renderMessage(`No harness profiles found in ${harnessesDirs().join(", ")}`));
    }
    return;
  }

  let hadError = false;
  const profiles: HarnessValidationProfile[] = [];
  for (const profile of targets) {
    if (!profile) continue;
    const issues = await validateHarnessProfile(profile);
    // A named custom harness gets the full check: once its bundle passes the
    // static checks, build it into an image and run a hello to confirm the CLI
    // actually launches (Docker + harness auth required). `harness validate`
    // with no name stays a fast static sweep across every profile.
    if (name && issues.length === 0 && profile.manifest.type === "custom") {
      const result = await smokeTestCustomHarness(profile, process.env);
      if (!result.ok) issues.push(`hello check failed: ${result.detail}`);
      else if (!json) logMessage(`hello ok · ${profile.manifest.name}: ${result.detail}`, "success");
    }
    const ok = issues.length === 0;
    profiles.push({ name: profile.manifest.name, ok, issues });
    if (issues.length > 0) hadError = true;
  }
  if (json) {
    printJson({ ok: !hadError, profiles } satisfies HarnessValidationOutput);
  } else {
    console.log(
      renderTable(profiles, [
        { header: "Status", value: (profile) => statusLabel(profile.ok) },
        { header: "Profile", value: (profile) => profile.name },
        { header: "Issues", value: (profile) => profile.issues.length, align: "right" },
      ]),
    );
    for (const profile of profiles) {
      if (profile.issues.length === 0) continue;
      console.log("");
      console.log(`${statusLabel(profile.ok)} ${profile.name}`);
      for (const issue of profile.issues) console.log(`  error: ${issue}`);
    }
  }
  if (hadError) process.exitCode = 1;
}

async function validateHarnessProfile(profile: LoadedUserHarness): Promise<string[]> {
  const issues: string[] = [];
  try {
    getAdapter(profile.manifest.name);
  } catch {
    issues.push("Missing or invalid effort setting; configure an explicit supported effort or declaration.");
  }
  if (profile.manifest.type === "custom") {
    const dockerfileRel = profile.manifest.dockerfile ?? "Dockerfile";
    const abs = resolveProfilePath(profile.profileDir, dockerfileRel);
    if (!(await isFile(abs))) {
      issues.push(`dockerfile is not a file: ${dockerfileRel}`);
    } else if (!customDockerfileLayersOnBaseImage(await readFile(abs, "utf8"))) {
      // The composed agent image must layer on the benchmark image, so the
      // Dockerfile must declare ARG BASE_IMAGE and its FINAL stage must be
      // FROM ${BASE_IMAGE} (a non-final reference does not become the agent image).
      issues.push(
        `dockerfile (${dockerfileRel}) must declare "ARG BASE_IMAGE" and its final stage must be ` +
          '"FROM ${BASE_IMAGE}" so the agent image layers on the benchmark image',
      );
    }
    if (profile.manifest.envFile) {
      const envFile = resolveProfilePath(profile.profileDir, profile.manifest.envFile);
      if (!(await isFile(envFile))) issues.push(`envFile is not a file: ${profile.manifest.envFile}`);
    }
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

async function findFilesNamed(root: string, name: string): Promise<string[]> {
  const found: string[] = [];
  const entries = await readdir(root, { withFileTypes: true });
  for (const entry of entries) {
    const full = join(root, entry.name);
    if (entry.isDirectory()) {
      if (isPreservedWorkspace(root, entries, entry.name)) continue;
      found.push(...(await findFilesNamed(full, name)));
    } else if (entry.isFile() && entry.name === name) {
      found.push(full);
    }
  }
  return found;
}

async function buildViewReport(root: string): Promise<ReturnType<typeof buildReport>> {
  const s = await stat(root);
  if (!s.isDirectory()) throw new Error(`report view requires a directory, got ${root}`);
  const reportJsons = await findFilesNamed(root, "report.json");
  return buildReport(await loadReportSources(reportJsons.length > 0 ? reportJsons : [root]));
}

function resolvePlanModel(harness: string, cliModel?: string): string | undefined {
  if (cliModel?.trim()) return cliModel.trim();
  const profile = loadHarnessProfileSync(harness);
  if (!profile) return undefined;
  const model = modelFromEnv(profile.manifest.type) ?? profile.manifest.model;
  return model && model.length > 0 ? model : undefined;
}

function planCellsFor(
  harnesses: string[],
  benchmarks: string[],
  repeats: number,
  cliModel?: string,
): PlanDraftCell[] {
  return benchmarks.flatMap((benchmark) =>
    harnesses.map((harness) => ({
      harness,
      benchmark,
      model: resolvePlanModel(harness, cliModel),
      repeats,
    })),
  );
}

async function loadHistoryResults(explicit: string[], fallback: string): Promise<RunResult[]> {
  const roots = explicit.length > 0 ? explicit.map((path) => resolve(path)) : [resolve(fallback)];
  const existing: string[] = [];
  for (const root of roots) {
    if (await isDirectory(root) || await isFile(root)) existing.push(root);
  }
  if (existing.length === 0) return [];
  return loadReportSources(existing);
}

async function findLatestPlan(roots: string[]): Promise<ConsumptionPlan | undefined> {
  const files: string[] = [];
  for (const root of roots) {
    if (root.endsWith("plan.json") && await isFile(root)) {
      files.push(root);
      continue;
    }
    if (await isDirectory(root)) files.push(...await findFilesNamed(root, "plan.json"));
  }
  let best: ConsumptionPlan | undefined;
  for (const file of files) {
    const plan = await readPlan(file);
    if (!plan) continue;
    if (!best || plan.generated_at > best.generated_at) best = plan;
  }
  return best;
}

async function snapshotWeeklyHarnessUsage(input: {
  roots: string[];
  plan?: ConsumptionPlan;
  snapshotDir?: string;
}): Promise<{ snapshotDir: string; recorded: RecordedSupportedHarnessSnapshots }> {
  const resolved = resolveSnapshotPeriod({ window: "week" });
  if ("error" in resolved) {
    throw new Error(resolved.error);
  }
  const snapshotDir = await resolveSnapshotDir(input.snapshotDir, input.roots);
  const results = await loadReportSources(input.roots);
  const plan = input.plan ?? await findLatestPlan(input.roots);
  const recorded = await recordSupportedHarnessSnapshots({
    snapshotDir,
    window: "week",
    period: resolved.period,
    supported: listAdapters(),
    plan,
    results,
    priceRules: loadPricingTable(process.env).rules,
  });
  return { snapshotDir, recorded };
}

function harnessCompleteSnapshot(input: {
  snapshotDir: string;
  roots: string[];
  plan?: ConsumptionPlan;
  json: boolean;
}): (run: RunArtifact) => Promise<void> {
  return async (run) => {
    await recordHarnessConsumptionAfterRun({
      snapshotDir: input.snapshotDir,
      harness: run.harness.name,
      current: run,
      roots: input.roots,
      plan: input.plan,
      priceRules: loadPricingTable(process.env).rules,
    });
    if (!input.json) {
      logMessage(`weekly snapshot ${run.harness.name} after harness (before judge)`, "success");
    }
  };
}

async function emitConsumptionPlan(input: {
  harnesses: string[];
  benchmarks: string[];
  repeats: number;
  model?: string;
  history: string[];
  resultsRoot: string;
  planOut?: string;
  reportOut?: string;
  planStart?: string;
}): Promise<{ plan: ConsumptionPlan; outDir: string }> {
  const plan = buildConsumptionPlan({
    cells: planCellsFor(input.harnesses, input.benchmarks, input.repeats, input.model),
    history: await loadHistoryResults(input.history, input.resultsRoot),
    plannedStart: input.planStart,
  });
  const outDir = resolve(input.planOut ?? input.reportOut ?? join(input.resultsRoot, "report"));
  await writePlan(outDir, plan);
  return { plan, outDir };
}

// A dry run snapshots every supported harness but prints only the planned ones.
function plannedHarnessReports(
  recorded: RecordedSupportedHarnessSnapshots,
  harnesses: string[],
): RecordedSupportedHarnessSnapshots["harnesses"] {
  return recorded.harnesses.filter((entry) => harnesses.includes(entry.harness));
}

// Text report for the CLI: derive per-benchmark entries from the raw report
// (cost priced from raw tokens against the active table) and render them.
function renderReportText(report: ReturnType<typeof buildReport>): string {
  const entries = deriveEntries(report.results, loadPricingTable(process.env).rules);
  return renderReportSummary(entries, report.generated_at);
}

export async function main(argv: string[] = process.argv): Promise<void> {
  process.exitCode = undefined;
  // Load harness auth + config from a local .env (cwd, or METABENCH_ENV_FILE)
  // before anything reads process.env. Shell-exported vars win; .env fills the
  // rest. Done first so every command and adapter sees the values.
  loadDotenv({ file: process.env.METABENCH_ENV_FILE });

  const program = new Command();
  const jsonRequested = argv.includes("--json");
  program.exitOverride();
  program
    .name("metabench")
    .description("Benchmark framework for AI agent harnesses and models")
    .version(VERSION)
    .option("--json", "Emit command-specific parseable JSON to stdout and disable human formatting")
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

  const isJson = (): boolean => jsonRequested || program.opts().json === true;

  program.configureOutput({
    writeOut: (text) => {
      if (isJson()) {
        printJson({ ok: true, output: text } satisfies CliTextOutput);
      } else {
        process.stdout.write(text);
      }
    },
    writeErr: (text) => {
      if (!isJson()) {
        const trimmed = text.trimEnd();
        process.stderr.write(trimmed ? `${renderMessage(trimmed, "error")}\n` : text);
      }
    },
  });

  program
    .command("run")
    .description("Run benchmarks against harnesses")
    .option("--harness <name>", "Harness adapter name (repeatable; --all defaults to every adapter)", collectOption, [])
    .option("--benchmark <slug>", 'Benchmark slug as "suite/task" (repeatable; --all defaults to every benchmark)', collectOption, [])
    .option("--all", "Run every selected harness against every selected benchmark")
    .option("--repeats <n>", "Repeats per harness x benchmark cell. Agents are stochastic and most judges are pass/fail, so a single repeat cannot separate two harnesses.", "1")
    .option("--verify-judge", "Grade every repeat twice and fail if the two verdicts differ. Proves the judge is a pure function of the agent's output plus the committed fixtures. Doubles grading cost; run it when authoring or changing a judge.")
    .option("--skip-judge", "Save the harness output and do not grade. Grade later with `metabench grade`.")
    .option("--model <model>", "Model alias to pass to the adapter (single-harness runs only)")
    .option("--dry-run", "Print the harness × benchmark expansion, write plan.json, and exit without running")
    .option("--history <path>", "Prior results or report.json used to estimate planned per-repeat rates (repeatable)", collectOption, [])
    .option("--plan-start <iso>", "UTC instant to place the serial capacity plan (default: now)")
    .option("--plan-out <dir>", "Directory for plan.json (default: --report-out or <results-dir>/report)")
    .option("--report-out <path>", "Matrix report output directory (default: <results-dir>/report)")
    .option("--results-dir <path>", "Results output directory", "results")
    .option("--cleanup <mode>", "Docker cleanup after the run: none, container, or full (default: container)")
    .action(async (opts) => {
      if (opts.skipJudge === true && opts.verifyJudge === true) {
        failCommand("--skip-judge cannot be combined with --verify-judge", isJson(), "run");
        return;
      }
      if (typeof opts.cleanup === "string") process.env.METABENCH_CLEANUP = opts.cleanup.trim();
      if (opts.verifyJudge === true) process.env.METABENCH_VERIFY_JUDGE = "1";
      try {
        cleanupMode(); // fail fast on an invalid --cleanup / METABENCH_CLEANUP
      } catch (err) {
        failCommand(err instanceof Error ? err.message : String(err), isJson(), "run");
        return;
      }
      if (!opts.dryRun) {
        // Fail before plan.json or the results dir are written.
        try {
          await ensureDockerAvailable();
        } catch (err) {
          failCommand(err instanceof Error ? err.message : String(err), isJson(), "run");
          return;
        }
        try {
          const recovered = await recoverStaleDockerArtifacts();
          if (!isJson() && (recovered.recovered > 0 || recovered.deferred > 0)) {
            logMessage(
              `cleanup recovery: removed=${recovered.recovered} deferred=${recovered.deferred}`,
            );
          }
        } catch (err) {
          failCommand(
            `stale cleanup recovery failed: ${err instanceof Error ? err.message : String(err)}`,
            isJson(),
            "run",
          );
          return;
        }
      }
      // First SIGINT/SIGTERM requests a graceful abort (no new repeats or
      // matrix combos; in-flight cleanup still runs). A second signal forces
      // immediate exit.
      let abortSignal: NodeJS.Signals | undefined;
      const onAbortSignal = (signal: NodeJS.Signals): void => {
        if (abortSignal) {
          // process.exit skips every finally block: reap this run's containers
          // first so a force-quit agent stops spending on the model API.
          removeOwnContainersSync();
          killDetachedChildrenSync();
          process.exit(signal === "SIGINT" ? 130 : 143);
        }
        abortSignal = signal;
        process.stderr.write(
          `[metabench] ${signal} — finishing the current step, then stopping (signal again to force exit)\n`,
        );
      };
      process.on("SIGINT", onAbortSignal);
      process.on("SIGTERM", onAbortSignal);
      try {
      const benchmarkRoots = await findBenchmarkRoots(process.cwd());
      const resultsRoot = resolve(opts.resultsDir);
      const repeat = parseRepeats(opts.repeats);
      if (repeat === undefined) {
        failCommand("--repeats must be a whole number between 1 and 100", isJson(), "run");
        return;
      }
      const planStart = typeof opts.planStart === "string" ? parsePlanStart(opts.planStart) : undefined;
      if (typeof opts.planStart === "string" && !planStart) {
        failCommand("--plan-start must be a valid ISO timestamp", isJson(), "run");
        return;
      }
      const historyPaths = optionValues(opts.history);
      const harnesses = optionValues(opts.harness);
      const benchmarkSlugs = optionValues(opts.benchmark);
      const matrixMode = opts.all === true || harnesses.length > 1 || benchmarkSlugs.length > 1;

      if (!matrixMode) {
        if (harnesses.length !== 1 || benchmarkSlugs.length !== 1) {
          failCommand("run requires --harness and --benchmark, or pass --all for matrix mode", isJson(), "run");
          return;
        }
        const loaded = await resolveBenchmark(benchmarkRoots, benchmarkSlugs[0]!);
        // Before plan.json exists: results inside the benchmark fail its tamper check.
        assertResultsOutsideBenchmark(loaded.dir, resultsRoot);
        const adapter = getAdapter(harnesses[0]!, { model: opts.model });

        if (!isJson()) {
          logMessage(
            `harness=${adapter.name} benchmark=${loaded.manifest.suite}/${loaded.manifest.id} repeat=${repeat} docker=true`,
          );
        }
        if (opts.dryRun) {
          const slug = `${loaded.manifest.suite}/${loaded.manifest.id}`;
          const { plan, outDir } = await emitConsumptionPlan({
            harnesses: [adapter.name],
            benchmarks: [slug],
            repeats: repeat,
            model: opts.model,
            history: historyPaths,
            resultsRoot,
            planOut: opts.planOut,
            reportOut: opts.reportOut,
            planStart,
          });
          const pricing = loadPricingTable(process.env);
          const { snapshotDir, recorded } = await snapshotWeeklyHarnessUsage({
            roots: [resultsRoot, outDir],
            plan,
          });
          const consumption = {
            week: compareConsumption({ window: "week", results: [], plan, priceRules: pricing.rules }),
            hour: compareConsumption({ window: "hour", results: [], plan, priceRules: pricing.rules }),
          };
          if (isJson()) {
            printJson({
              ok: true,
              dry_run: true,
              harness: adapter.name,
              benchmark: slug,
              repeat,
              plan,
              consumption,
              snapshots: recorded,
            });
          } else {
            logMessage(`plan written to ${outDir}/plan.json`, "success");
            console.log(renderHarnessConsumptionReports(plannedHarnessReports(recorded, [adapter.name])));
            logMessage(`weekly snapshots written for ${recorded.harnesses.length} harness(es) under ${snapshotDir}`, "success");
            logMessage("dry run — no containers built, no API spend", "success");
          }
          return;
        }
        const { plan, outDir } = await emitConsumptionPlan({
          harnesses: [adapter.name],
          benchmarks: [`${loaded.manifest.suite}/${loaded.manifest.id}`],
          repeats: repeat,
          model: opts.model,
          history: historyPaths,
          resultsRoot,
          planOut: opts.planOut,
          reportOut: opts.reportOut,
          planStart,
        });
        const snapshotDir = await resolveSnapshotDir(undefined, [resultsRoot, outDir]);
        let run: Awaited<ReturnType<typeof runBenchmark>>;
        try {
          run = await runBenchmark({
            loaded,
            adapter,
            resultsRoot,
            metabenchVersion: VERSION,
            repeat,
            shouldStop: () => abortSignal !== undefined,
            ...(opts.skipJudge === true ? { skipJudge: true } : {}),
            onHarnessComplete: harnessCompleteSnapshot({
              snapshotDir,
              roots: [resultsRoot, outDir],
              plan,
              json: isJson(),
            }),
          });
        } catch (err) {
          if (!(err instanceof RunAbortedError) || !abortSignal) throw err;
          const error = `run aborted by ${abortSignal}`;
          if (isJson()) {
            printJson({ ok: false, error });
          } else {
            logMessage(error, "error");
          }
          process.exitCode = abortSignal === "SIGINT" ? 130 : 143;
          return;
        }
        if (run.judgeDeferred || !run.summary) {
          if (abortSignal) {
            const error = `run aborted by ${abortSignal}`;
            if (isJson()) printJson({ ok: false, error });
            else logMessage(error, "error");
            process.exitCode = abortSignal === "SIGINT" ? 130 : 143;
            return;
          }
          if (isJson()) {
            printJson({ ok: true, judge_deferred: true, results: run.resultDir });
          } else {
            logMessage(`judge deferred — results in ${run.resultDir}`, "success");
          }
          return;
        }
        const { summary, resultDir } = run;

        if (isJson()) {
          if (abortSignal) {
            printJson({ ok: false, error: `run aborted by ${abortSignal}`, summary });
          } else {
            printJson(summary);
          }
        } else {
          logMessage(`summary written to ${resultDir}/summary.json`, "success");
          console.log(renderRunSummary(summary));
          if (abortSignal) logMessage(`${abortSignal} received — run stopped gracefully`, "error");
        }
        if (abortSignal) process.exitCode = abortSignal === "SIGINT" ? 130 : 143;
        return;
      }

      const selectedHarnesses = harnesses.length > 0 ? harnesses : listAdapters();
      const selectedBenchmarks =
        benchmarkSlugs.length > 0
          ? benchmarkSlugs
          : (await discoverBenchmarks(benchmarkRoots)).map((b) => `${b.suite}/${b.task}`);

      if (opts.model && selectedHarnesses.length > 1) {
        failCommand(
          "--model cannot be used with multiple harnesses: model IDs are provider-specific. Pin per harness via METABENCH_*_MODEL env vars or the harness profile.",
          isJson(),
          "run",
        );
        return;
      }

      // Fail fast before any spend: resolve every benchmark and harness up
      // front, so a typo aborts the matrix at combo 0 instead of after
      // combo N-1 (and the completed combos still get their report).
      const resolvedBenchmarks = new Map<string, Awaited<ReturnType<typeof resolveBenchmark>>>();
      try {
        for (const slug of selectedBenchmarks) {
          const loaded = await resolveBenchmark(benchmarkRoots, slug);
          assertResultsOutsideBenchmark(loaded.dir, resultsRoot);
          resolvedBenchmarks.set(slug, loaded);
        }
        for (const harness of selectedHarnesses) {
          getAdapter(harness, { model: opts.model });
        }
      } catch (err) {
        failCommand(err instanceof Error ? err.message : String(err), isJson(), "run");
        return;
      }

      const total = selectedHarnesses.length * selectedBenchmarks.length;
      if (!isJson()) {
        logMessage(`matrix: ${selectedHarnesses.length} harness(es) × ${selectedBenchmarks.length} benchmark(s) = ${total} combination(s), repeat=${repeat}`);
      }
      if (opts.dryRun) {
        const { plan, outDir } = await emitConsumptionPlan({
          harnesses: selectedHarnesses,
          benchmarks: selectedBenchmarks,
          repeats: repeat,
          model: opts.model,
          history: historyPaths,
          resultsRoot,
          planOut: opts.planOut,
          reportOut: opts.reportOut,
          planStart,
        });
        const pricing = loadPricingTable(process.env);
        const { snapshotDir, recorded } = await snapshotWeeklyHarnessUsage({
          roots: [resultsRoot, outDir],
          plan,
        });
        const consumption = {
          week: compareConsumption({ window: "week", results: [], plan, priceRules: pricing.rules }),
          hour: compareConsumption({ window: "hour", results: [], plan, priceRules: pricing.rules }),
        };
        if (isJson()) {
          printJson({
            ok: true,
            dry_run: true,
            repeat,
            combinations: selectedBenchmarks.flatMap((benchmark) =>
              selectedHarnesses.map((harness) => ({ harness, benchmark })),
            ),
            plan,
            consumption,
            snapshots: recorded,
          });
        } else {
          for (const benchmark of selectedBenchmarks) {
            for (const harness of selectedHarnesses) {
              logMessage(`  ${harness} × ${benchmark}`);
            }
          }
          logMessage(`plan written to ${outDir}/plan.json`, "success");
          console.log(renderHarnessConsumptionReports(plannedHarnessReports(recorded, selectedHarnesses)));
          logMessage(`weekly snapshots written for ${recorded.harnesses.length} harness(es) under ${snapshotDir}`, "success");
          logMessage("dry run — no containers built, no API spend", "success");
        }
        return;
      }

      const { plan, outDir: planDir } = await emitConsumptionPlan({
        harnesses: selectedHarnesses,
        benchmarks: selectedBenchmarks,
        repeats: repeat,
        model: opts.model,
        history: historyPaths,
        resultsRoot,
        planOut: opts.planOut,
        reportOut: opts.reportOut,
        planStart,
      });

      const results: RunResult[] = [];
      const failures: MatrixRunFailure[] = [];
      let deferred = 0;
      const snapshotDir = await resolveSnapshotDir(undefined, [resultsRoot, planDir]);
      const onHarnessComplete = harnessCompleteSnapshot({
        snapshotDir,
        roots: [resultsRoot, planDir],
        plan,
        json: isJson(),
      });
      let combo = 0;
      for (const benchmark of selectedBenchmarks) {
        if (abortSignal) break;
        const loaded = resolvedBenchmarks.get(benchmark)!;
        for (const harness of selectedHarnesses) {
          if (abortSignal) break;
          combo += 1;
          const adapter = getAdapter(harness, { model: opts.model });
          if (!isJson()) {
            logMessage(
              `matrix run [${combo}/${total}]: harness=${adapter.name} benchmark=${loaded.manifest.suite}/${loaded.manifest.id} docker=true`,
            );
          }
          try {
            const run = await runBenchmark({
              loaded,
              adapter,
              resultsRoot,
              metabenchVersion: VERSION,
              repeat,
              shouldStop: () => abortSignal !== undefined,
              ...(opts.skipJudge === true ? { skipJudge: true } : {}),
              onHarnessComplete,
            });
            results.push(...run.runs);
            if (run.judgeDeferred) deferred += 1;
            else if (run.summary && !isJson()) logSummary(run.summary);
          } catch (err) {
            const error = err instanceof Error ? err.message : String(err);
            failures.push({ harness, benchmark, error });
            if (!isJson()) logMessage(`matrix run failed: harness=${harness} benchmark=${benchmark}: ${error}`, "error");
          }
        }
      }
      if (abortSignal && !isJson()) {
        logMessage(`${abortSignal} received — matrix stopped gracefully`, "error");
      }
      if (results.length === 0) {
        if (!abortSignal && failures.length === 0 && deferred > 0) {
          const message = "judge deferred";
          if (isJson()) printJson({ ok: true, judge_deferred: true, results: resultsRoot });
          else logMessage(`${message} — results in ${resultsRoot}`, "success");
          return;
        }
        const message = abortSignal
          ? "aborted before any combination completed — no report written"
          : "no results to report";
        if (isJson()) {
          printJson({ ok: false, error: message, failures });
        } else {
          logMessage(message, "error");
        }
        process.exitCode = abortSignal === "SIGINT" ? 130 : abortSignal === "SIGTERM" ? 143 : 1;
        return;
      }

      const report = buildReport(results);
      const outDir = resolve(opts.reportOut ?? join(resultsRoot, "report"));
      await writeReport(outDir, report);
      if (abortSignal) {
        process.exitCode = abortSignal === "SIGINT" ? 130 : 143;
      } else if (failures.length > 0) {
        if (!isJson()) logMessage(`matrix completed with ${failures.length} failed combination(s)`, "error");
        process.exitCode = 1;
      }
      if (isJson()) {
        if (abortSignal) {
          printJson({
            ok: false,
            error: `matrix aborted by ${abortSignal}`,
            report,
            failures,
          } satisfies MatrixRunFailureOutput);
        } else if (failures.length > 0) {
          printJson({
            ok: false,
            error: `matrix completed with ${failures.length} failed combination(s)`,
            report,
            failures,
          } satisfies MatrixRunFailureOutput);
        } else {
          printJson(report);
        }
      } else {
        logMessage(`matrix report written to ${outDir}/report.json`, "success");
        console.log(renderReportText(report));
      }
      } finally {
        process.off("SIGINT", onAbortSignal);
        process.off("SIGTERM", onAbortSignal);
      }
    });

  program
    .command("grade")
    .description("Grade repeats saved by --skip-judge and write a report")
    .argument("[results-dir]", "Results directory to scan", "results")
    .action(async (resultsDir: string) => {
      const root = resolve(resultsDir);
      try {
        const graded = await gradeDeferredResults(root);
        if (graded.length === 0) {
          if (isJson()) printJson({ ok: true, graded: 0 });
          else logMessage("no deferred repeats to grade", "success");
          return;
        }
        const results = await loadReportSources([root]);
        const report = buildReport(results);
        const outDir = join(root, "report");
        await writeReport(outDir, report);
        if (isJson()) {
          printJson({ ok: true, graded: graded.length, report: outDir, results: report });
        } else {
          logMessage(`graded ${graded.length} repeat(s)`, "success");
          logMessage(`report written to ${outDir}/report.json`, "success");
          console.log(renderReportText(report));
        }
      } catch (err) {
        failCommand(err instanceof Error ? err.message : String(err), isJson(), "grade");
      }
    });

  const reportCommand = program
    .command("report")
    .description("Merge, view, and inspect planned vs actual consumption")
    .action(() => {
      if (isJson()) {
        printJsonError("report requires a subcommand", "report");
      } else {
        reportCommand.outputHelp();
      }
      process.exitCode = 1;
    });

  reportCommand
    .command("merge")
    .description("Create report.json from run.json + judge.json pairs")
    .argument("<paths...>", "Paths to scan for run/judge pairs, or direct report.json files")
    .option("--out <dir>", "Output directory for report.json", ".")
    .action(async (paths, opts) => {
      const roots = (paths as string[]).map((p) => resolve(p));
      const missing = roots.find((p) => !existsSync(p));
      if (missing) {
        failCommand(`path not found: ${missing}`, isJson(), "report merge");
        return;
      }
      const results = await loadReportSources(roots);
      const report = buildReport(results);
      const outDir = resolve(opts.out);
      await writeReport(outDir, report);
      if (isJson()) {
        printJson(report);
      } else {
        logMessage(`wrote ${outDir}/report.json`, "success");
        console.log(renderReportText(report));
      }
    });

  reportCommand
    .command("consumption")
    .description("Derive planned vs actual token and cost consumption by UTC week or hour")
    .argument("<paths...>", "Paths to scan for run/judge pairs, report.json, or plan.json")
    .option("--window <window>", "Bucket size: week or hour", "week")
    .option("--plan <file>", "plan.json to compare against (default: newest plan.json under the given paths)")
    .option("--week <iso-week>", "ISO week to open/close snapshots for (default: current UTC week)")
    .option("--period <key>", "Period key to open/close snapshots for (ISO week or UTC hour)")
    .option("--snapshot-dir <dir>", "Directory for per-harness before/after snapshots (default: <first-path>/snapshots)")
    .action(async (paths, opts) => {
      const window = parseConsumptionWindow(opts.window);
      if (!window) {
        failCommand("--window must be week or hour", isJson(), "report consumption");
        return;
      }
      const resolvedPeriod = resolveSnapshotPeriod({
        window,
        week: typeof opts.week === "string" ? opts.week : undefined,
        period: typeof opts.period === "string" ? opts.period : undefined,
      });
      if ("error" in resolvedPeriod) {
        failCommand(resolvedPeriod.error, isJson(), "report consumption");
        return;
      }
      const roots = (paths as string[]).map((path) => resolve(path));
      const missing = roots.find((p) => !existsSync(p));
      if (missing) {
        failCommand(`path not found: ${missing}`, isJson(), "report consumption");
        return;
      }
      const results = await loadReportSources(roots);
      const pricing = loadPricingTable(process.env);
      let plan: ConsumptionPlan | undefined;
      if (typeof opts.plan === "string") {
        plan = await readPlan(resolve(opts.plan));
        if (!plan) {
          failCommand(`invalid or missing plan: ${opts.plan}`, isJson(), "report consumption");
          return;
        }
      } else {
        plan = await findLatestPlan(roots);
      }
      const snapshotDir = await resolveSnapshotDir(
        typeof opts.snapshotDir === "string" ? resolve(opts.snapshotDir) : undefined,
        roots,
      );
      const recorded = await recordSupportedHarnessSnapshots({
        snapshotDir,
        window,
        period: resolvedPeriod.period,
        supported: listAdapters(),
        plan,
        results,
        priceRules: pricing.rules,
      });
      if (isJson()) {
        printJson({
          ok: true,
          window,
          period: recorded.period,
          plan: plan ?? null,
          consumption: recorded.consumption,
          delta: recorded.delta,
          harnesses: recorded.harnesses.map((entry) => ({
            harness: entry.harness,
            baseline: entry.baseline,
            snapshots: {
              before: entry.before,
              after: entry.after,
              before_path: entry.beforePath,
              after_path: entry.afterPath,
            },
            consumption: entry.consumption,
            delta: entry.delta,
          })),
        });
      } else {
        console.log(renderHarnessConsumptionReports(recorded.harnesses));
      }
    });

  reportCommand
    .command("view")
    .description("Serve an interactive viewer for a results or report directory")
    .argument("<dir>", "Directory containing results or report.json files")
    .action(async (dir) => {
      const root = resolve(dir);
      const report = await buildViewReport(root);
      const pricing = loadPricingTable(process.env);
      const plan = await findLatestPlan([root]);
      const html = renderViewerHtml(report, pricing, plan ? { plan } : undefined);
      const entryCount = deriveEntries(report.results, pricing.rules).length;
      const json = `${JSON.stringify(report, null, 2)}\n`;
      const planJson = plan ? `${JSON.stringify(plan, null, 2)}\n` : undefined;
      const server = createServer((req, res) => {
        if (rejectForeignHost(req, res)) return;
        const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
        if (path === "/") {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end(html);
          return;
        }
        if (path === "/report.json") {
          res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
          res.end(json);
          return;
        }
        if (path === "/plan.json" && planJson) {
          res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
          res.end(planJson);
          return;
        }
        res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
        res.end("not found\n");
      });
      await new Promise<void>((resolveListen, rejectListen) => {
        server.once("error", rejectListen);
        server.listen(0, "127.0.0.1", () => resolveListen());
      });
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("viewer server did not bind to a TCP port");
      const url = `http://127.0.0.1:${address.port}/`;
      if (isJson()) {
        printJson({ ok: true, url, entries: entryCount });
      } else {
        logMessage(`viewing ${root} (${entryCount} entr${entryCount === 1 ? "y" : "ies"})`, "success");
        console.log(url);
      }
      await new Promise<void>((resolveStop) => {
        const stop = () => server.close(() => resolveStop());
        process.once("SIGINT", stop);
        process.once("SIGTERM", stop);
      });
    });

  const harnessCommand = program
    .command("harness")
    .description("Manage harness profiles in ./.metabench/harnesses, ~/.metabench/harnesses, and the bundled harnesses")
    .option("--show <name>", "Print a user harness manifest")
    .action(async (opts) => {
      if (opts.show) {
        const profile = loadHarnessProfileSync(String(opts.show));
        if (!profile) {
          failCommand(`harness profile "${opts.show}" not found`, isJson(), "harness");
          return;
        }
        if (isJson()) {
          printJson(profile.manifest);
        } else {
          console.log(heading("Harness manifest"));
          console.log(renderHarnessManifest(profile));
        }
        return;
      }

      if (isJson()) {
        printJsonError("harness requires --show or a subcommand", "harness");
      } else {
        harnessCommand.outputHelp();
      }
      process.exitCode = 1;
    });

  harnessCommand
    .command("create")
    .description("Create a harness profile")
    .argument("<name>", "Harness profile name")
    .option("--type <type>", "Base harness type: antigravity, claude-code, codex, grok, kimicode, musecode, or opencode (custom harnesses are hand-authored bundles)")
    .option("--model <model>", "Default model for the profile")
    .option("--skill <path>", "Add a SKILL.md directory to the profile", collectOption, [])
    .option("--plugin <selector>", "Add a plugin selector/module to the profile", collectOption, [])
    .option("--marketplace <source>", "Add a plugin marketplace source", collectOption, [])
    .option("--config <json-or-path>", "Adapter config JSON object or path")
    .option("--agent <name>", "Default opencode agent")
    .option("--extra-arg <arg>", "Extra CLI arg to pass to the harness", collectOption, [])
    .option("--force", "Replace an existing profile with the same name")
    .option("--overwrite", "Alias for --force")
    .action(async (name, opts) => {
      await createHarnessCommand(name, opts, isJson());
    });

  harnessCommand
    .command("list")
    .description("List harness profiles")
    .action(() => {
      const profiles = listHarnessProfiles();
      if (isJson()) {
        printJson(profiles);
        return;
      }
      if (profiles.length === 0) {
        console.log(renderMessage(`No harness profiles found in ${harnessesDirs().join(", ")}`));
        return;
      }
      console.log(renderHarnessProfileTable(profiles));
    });

  harnessCommand
    .command("remove")
    .alias("rm")
    .description("Remove a project or user harness profile")
    .argument("<name>", "Harness profile name")
    .action(async (name) => {
      await removeHarnessCommand(name, isJson());
    });

  harnessCommand
    .command("validate")
    .description("Validate harness profiles (a named custom harness is also built and hello-checked)")
    .argument("[name]", "Harness profile name (default: validate all)")
    .action(async (name) => {
      await validateHarnessCommand(name, isJson());
    });

  harnessCommand
    .command("install-skill")
    .description("Install the bundled create-custom-harness and create-harness-config authoring skills into a Claude Code skills directory")
    .option("--project", "Install into <cwd>/.claude/skills instead of ~/.claude/skills")
    .option("--dest <dir>", "Install into an explicit skills directory")
    .action(async (opts) => {
      await installSkillCommand(HARNESS_SKILLS, "harness install-skill", opts, isJson());
    });

  const benchmarkCommand = program
    .command("benchmark")
    .description("Manage benchmarks")
    .action(() => {
      if (isJson()) {
        printJsonError("benchmark requires a subcommand", "benchmark");
      } else {
        benchmarkCommand.outputHelp();
      }
      process.exitCode = 1;
    });

  benchmarkCommand
    .command("list")
    .description("List available benchmarks")
    .action(async () => {
      const benchmarks = await listBenchmarkRecords();
      if (isJson()) {
        printJson(benchmarks);
        return;
      }
      if (benchmarks.length === 0) {
        console.log(renderMessage("No benchmarks found"));
        return;
      }
      console.log(
        renderTable(
          benchmarks,
          [
            { header: "Benchmark", value: (row) => row.benchmark },
            { header: "Type", value: (row) => row.type },
          ],
        ),
      );
    });

  benchmarkCommand
    .command("view")
    .description("Open an interactive browser for available benchmarks")
    .option("--no-open", "Serve the viewer without opening the default browser")
    .action(async (opts) => {
      const roots = await findBenchmarkRoots(process.cwd());
      const configured = process.env.METABENCH_HOME?.trim();
      const builtInRoot = configured ? await builtInBenchmarksRoot() : undefined;
      const benchmarks = (await discoverBenchmarks(roots)).filter(
        (benchmark) => !configured || benchmarkRootType(benchmark.root, builtInRoot) !== "Built-in",
      );
      const viewer = await buildBenchmarkViewer(benchmarks);
      const server = createServer((req, res) => {
        if (rejectForeignHost(req, res)) return;
        const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
        if (path === "/") {
          res.writeHead(200, {
            "content-type": "text/html; charset=utf-8",
            "cache-control": "no-store",
            "content-security-policy":
              "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data:; frame-src 'self'; object-src 'self'; base-uri 'none'; frame-ancestors 'none'",
            "x-content-type-options": "nosniff",
          });
          res.end(viewer.html);
          return;
        }
        const asset = viewer.assets.get(path);
        if (asset) {
          let size: number;
          try {
            size = statSync(asset.path).size;
          } catch {
            res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
            res.end("not found\n");
            return;
          }
          const plan = planViewerAssetResponse({
            range: typeof req.headers.range === "string" ? req.headers.range : undefined,
            size,
            mediaType: asset.mediaType,
          });
          if (req.method === "HEAD" || plan.status === 416) {
            res.writeHead(plan.status, plan.headers);
            res.end();
            return;
          }
          const stream = createReadStream(
            asset.path,
            plan.start === undefined ? undefined : { start: plan.start, end: plan.end },
          );
          stream.once("open", () => {
            res.writeHead(plan.status, plan.headers);
            stream.pipe(res);
          });
          stream.once("error", () => {
            if (!res.headersSent) res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
            res.end("not found\n");
          });
          return;
        }
        res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
        res.end("not found\n");
      });
      await new Promise<void>((resolveListen, rejectListen) => {
        server.once("error", rejectListen);
        server.listen(0, "127.0.0.1", () => resolveListen());
      });
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("benchmark viewer did not bind to a TCP port");
      const url = `http://127.0.0.1:${address.port}/`;
      if (isJson()) {
        printJson({ ok: true, url, benchmarks: benchmarks.length });
      } else {
        logMessage(
          `viewing ${benchmarks.length} benchmark${benchmarks.length === 1 ? "" : "s"}`,
          "success",
        );
        console.log(url);
        if (opts.open !== false) openBrowser(url);
      }
      await new Promise<void>((resolveStop) => {
        let stopping = false;
        const stop = () => {
          if (stopping) return;
          stopping = true;
          server.close(() => resolveStop());
          server.closeAllConnections();
        };
        process.once("SIGINT", stop);
        process.once("SIGTERM", stop);
      });
    });

  benchmarkCommand
    .command("validate")
    .description("Sanity-check a benchmark manifest, workspace, judge, and scripts")
    .argument("[slug]", 'Benchmark "suite/task" (default: validate all)')
    .option("--deep", "Run task-quality audit checks in addition to basic validation")
    .option("--audit-out <path>", "Write a structured deep audit JSON report")
    .option("--build", "Also build the benchmark Docker image (requires Docker)")
    .action(async (slug, opts) => {
      await validateBenchmarkCommand(slug, opts, isJson());
    });

  benchmarkCommand
    .command("install-skill")
    .description("Install the bundled create-benchmark authoring skill into a Claude Code skills directory")
    .option("--project", "Install into <cwd>/.claude/skills instead of ~/.claude/skills")
    .option("--dest <dir>", "Install into an explicit skills directory")
    .action(async (opts) => {
      await installSkillCommand([BENCHMARK_SKILL], "benchmark install-skill", opts, isJson());
    });

  registerCloudCommands(program, {
    isJson,
    fail: (message, command) => failCommand(message, isJson(), command),
    log: logMessage,
  });

  try {
    await program.parseAsync(argv);
  } catch (err) {
    const commanderError = err as { code?: string; exitCode?: number };
    if (commanderError.code === "commander.helpDisplayed" || commanderError.code === "commander.version") {
      process.exitCode = commanderError.exitCode ?? 0;
      return;
    }
    const message = err instanceof Error ? err.message : String(err);
    if (message === "(outputHelp)") {
      process.exitCode = commanderError.exitCode ?? 0;
      return;
    }
    if (isJson()) {
      printJsonError(message);
      process.exitCode = commanderError.exitCode ?? 1;
      return;
    }
    if (commanderError.code?.startsWith("commander.")) {
      process.exitCode = commanderError.exitCode ?? 1;
      return;
    }
    throw err;
  } finally {
    await removeBuiltImagesIfRequested();
  }
}

// --cleanup full: remove every image this process built, after the WHOLE run —
// matrix combos share the benchmark image, so per-combo removal would break
// later combos (and the in-process build memoization). Runs in main's finally
// so a failed run still cleans up; a removal failure warns instead of masking
// the run's own outcome.
async function removeBuiltImagesIfRequested(): Promise<void> {
  let full = false;
  try {
    full = cleanupMode() === "full";
  } catch {
    return; // invalid mode was already reported by the command that used it
  }
  if (!full) {
    releaseTrackedImages();
    return;
  }
  try {
    await removeTrackedImages((ref) => removeImage(ref));
  } catch (err) {
    process.stderr.write(
      `[metabench] WARNING: --cleanup full image removal failed: ${err instanceof Error ? err.message : String(err)}\n`,
    );
  }
}

function parseHarnessType(value: unknown): UserHarnessType | undefined {
  if (value === undefined) return undefined;
  if (isHarnessType(value)) return value;
  throw new Error(`unsupported harness type "${String(value)}"`);
}
