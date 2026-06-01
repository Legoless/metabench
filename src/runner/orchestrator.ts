import { createHash } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import type { HarnessAdapter, AdapterRunResult } from "../adapters/types.js";
import {
  findTrack,
  resolveDockerConfig,
  type DockerConfig,
  type DockerMount,
  type LoadedManifest,
  type Track,
} from "../benchmarks/manifest.js";
import { summarize, type RunSummary } from "../results/aggregate.js";
import {
  PerfResultSchema,
  TestResultSchema,
  type AgentClaim,
  type PerfResultJson,
  type RunResult,
} from "../results/schema.js";
import { writeResult } from "../results/writer.js";
import { generateRunId, hostInfo } from "../util/env.js";
import { runShell, type ExecResult } from "../util/exec.js";
import { budgetsFromManifest } from "./budgets.js";
import {
  buildImage,
  ensureDockerAvailable,
  runInContainer,
  type DockerImageIdentity,
} from "./docker.js";
import {
  fingerprintReferenceWorkspace,
  hostFingerprint,
  imageFingerprint,
  lookupReferencePerf,
  storeReferencePerf,
} from "./reference-cache.js";
import { diffWorkspace, provisionWorkspace, snapshotDirectory, type WorkspaceDiff } from "./workspace.js";

export interface OrchestratorOptions {
  loaded: LoadedManifest;
  adapter: HarnessAdapter;
  trackId?: string;
  resultsRoot: string;
  metabenchVersion: string;
  rebenchReference: boolean;
  repeat: number;
  docker: boolean;
}

export interface RepeatedResult {
  summary: RunSummary;
  runs: RunResult[];
  resultDir: string;
}

export async function runBenchmark(opts: OrchestratorOptions): Promise<RepeatedResult> {
  const { loaded, adapter } = opts;
  const { manifest } = loaded;
  const track = findTrack(manifest, opts.trackId);
  const runId = generateRunId();

  const resultDir = join(opts.resultsRoot, runId, manifest.suite, manifest.task);
  await mkdir(resultDir, { recursive: true });

  // Determine docker state once and build the image up front (memoized in
  // docker.ts), so the same toolchain serves every repeat's test + perf and
  // the reference perf, and build time is not charged to any stage timeout.
  const dockerCfg = resolveDockerConfig(manifest, track);
  const dockerEnabled = opts.docker && !!dockerCfg && dockerCfg.enabled !== false;
  let image: DockerImageIdentity | undefined;
  if (dockerEnabled) {
    await ensureDockerAvailable();
    const ref = dockerCfg!.image ?? `metabench-${manifest.suite}-${manifest.task}:latest`;
    image = await buildImage(loaded.dir, dockerCfg!.dockerfile, sanitizeTag(ref), dockerCfg!.build_args);
  }

  // Reference perf is shared across all repeats (the agent doesn't influence it).
  // Compute once, reuse for every repeat's RunResult.
  const referencePerf = await acquireReferencePerf(
    opts,
    track,
    loaded,
    resultDir,
    dockerEnabled,
    dockerCfg,
    image,
  );

  const runs: RunResult[] = [];
  for (let i = 0; i < opts.repeat; i++) {
    const repeatDir = join(resultDir, String(i));
    await mkdir(repeatDir, { recursive: true });
    const result = await runOnce({
      loaded,
      adapter,
      track,
      runId,
      repeatIndex: i,
      repeatDir,
      metabenchVersion: opts.metabenchVersion,
      referencePerf,
      dockerEnabled,
      dockerCfg,
      image,
    });
    runs.push(result);
    process.stderr.write(
      `[metabench] repeat ${i + 1}/${opts.repeat}: ` +
        `correctness=${(result.correctness.pass_rate * 100).toFixed(1)}% ` +
        `cost=$${result.run_cost.cost_usd.toFixed(4)} ` +
        `throughput_ratio=${result.performance.throughput_ratio.toFixed(3)}\n`,
    );
  }

  const summary = summarize(runs);
  await writeFile(join(resultDir, "summary.json"), JSON.stringify(summary, null, 2) + "\n", "utf8");
  return { summary, runs, resultDir };
}

interface RunOnceOptions {
  loaded: LoadedManifest;
  adapter: HarnessAdapter;
  track: Track;
  runId: string;
  repeatIndex: number;
  repeatDir: string;
  metabenchVersion: string;
  referencePerf: { perf: PerfResultJson; cached: boolean; measuredAt: string };
  dockerEnabled: boolean;
  dockerCfg: DockerConfig | undefined;
  image: DockerImageIdentity | undefined;
}

async function runOnce(opts: RunOnceOptions): Promise<RunResult> {
  const { loaded, adapter, track, repeatDir, referencePerf, dockerEnabled, dockerCfg, image } = opts;
  const { manifest, dir: benchmarkDir, prompt } = loaded;

  const workspace = await provisionWorkspace(
    join(benchmarkDir, track.workspace_template),
    `${opts.runId}-${opts.repeatIndex}`,
  );

  try {
    const preSnapshot = await snapshotDirectory(workspace.workDir);

    const adapterResult = await adapter.run({
      prompt,
      workspaceDir: workspace.workDir,
      benchmarkDir,
      manifest,
      track,
      budgets: budgetsFromManifest(manifest),
      env: {
        runId: `${opts.runId}-${opts.repeatIndex}`,
        logDir: repeatDir,
      },
    });

    const diff = await diffWorkspace(workspace.workDir, preSnapshot);
    await writeFile(join(repeatDir, "workspace-diff.json"), JSON.stringify(diff, null, 2), "utf8");

    const missingOnDisk: string[] = [];
    for (const rel of track.agent_must_produce) {
      try {
        await stat(join(workspace.workDir, rel));
      } catch {
        missingOnDisk.push(rel);
      }
    }

    const agentClaim = await evaluateAgentClaim(
      adapterResult,
      diff,
      workspace.workDir,
      repeatDir,
    );

    const testRawPath = join(repeatDir, "test-result.json");
    const perfRawPath = join(repeatDir, "perf-result.json");
    const completionPath = adapterResult.completion
      ? join(repeatDir, "completion.json")
      : undefined;

    const allMissing = missingOnDisk.length === track.agent_must_produce.length;
    const skipReason = !agentClaim.contract_valid
      ? `completion contract invalid: ${agentClaim.errors.join("; ")}`
      : allMissing
        ? "no agent_must_produce files exist after run"
        : undefined;

    let testJson;
    if (skipReason) {
      testJson = {
        passed: 0,
        failed: 0,
        total: 0,
        failures: [],
        duration_seconds: 0,
        skipped_reason: skipReason,
      };
      await writeFile(testRawPath, JSON.stringify(testJson, null, 2), "utf8");
    } else {
      testJson = await runTestCommand(
        track,
        workspace.workDir,
        benchmarkDir,
        testRawPath,
        completionPath,
        loaded,
        dockerEnabled,
        dockerCfg,
        image,
      );
    }

    const perfJson = await runPerfCommand(
      track,
      workspace.workDir,
      benchmarkDir,
      perfRawPath,
      completionPath,
      loaded,
      dockerEnabled,
      dockerCfg,
      image,
    );

    const fixturesTotal = testJson.total ?? 0;
    const fixturesPassed = testJson.passed ?? 0;
    const fixturesFailed = testJson.failed ?? 0;
    const passRate = fixturesTotal > 0 ? fixturesPassed / fixturesTotal : 0;

    const throughputRatio =
      referencePerf.perf.hashes_per_second > 0
        ? perfJson.hashes_per_second / referencePerf.perf.hashes_per_second
        : 0;
    const wallclockRatio =
      perfJson.wall_clock_seconds > 0
        ? referencePerf.perf.wall_clock_seconds / perfJson.wall_clock_seconds
        : 0;

    const result: RunResult = {
      schema: "metabench/result/v1",
      run_id: opts.runId,
      repeat_index: opts.repeatIndex,
      timestamp: new Date().toISOString(),
      metabench: { version: opts.metabenchVersion },
      host: hostInfo(),
      benchmark: {
        suite: manifest.suite,
        task: manifest.task,
        track: track.id,
        manifest_sha: await fileSha(loaded.manifestPath),
      },
      harness: {
        name: adapter.name,
        version: (await adapter.describe()).version,
        ...(adapterResult.modelId ? { model: adapterResult.modelId } : {}),
      },
      run_cost: adapterRunCostWithClaim(adapterResult, agentClaim),
      agent_claim: agentClaim,
      correctness: {
        fixtures_total: fixturesTotal,
        fixtures_passed: fixturesPassed,
        fixtures_failed: fixturesFailed,
        pass_rate: passRate,
        missing_required_files: missingOnDisk,
        failures: testJson.failures ?? [],
      },
      performance: {
        agent: {
          hashes_per_second: perfJson.hashes_per_second,
          wall_clock_seconds: perfJson.wall_clock_seconds,
          threads: perfJson.threads,
          duration_seconds: perfJson.duration_seconds,
          ...(perfJson.samples ? { samples: perfJson.samples } : {}),
        },
        reference: {
          hashes_per_second: referencePerf.perf.hashes_per_second,
          wall_clock_seconds: referencePerf.perf.wall_clock_seconds,
          threads: referencePerf.perf.threads,
          duration_seconds: referencePerf.perf.duration_seconds,
          ...(referencePerf.perf.samples ? { samples: referencePerf.perf.samples } : {}),
          cached: referencePerf.cached,
          measured_at: referencePerf.measuredAt,
        },
        throughput_ratio: throughputRatio,
        wallclock_ratio: wallclockRatio,
      },
      artifacts: {
        test_raw: "test-result.json",
        perf_raw: "perf-result.json",
        ...(adapterResult.rawTranscriptPath ? { transcript: adapterResult.rawTranscriptPath } : {}),
        ...(completionPath ? { completion: "completion.json" } : {}),
      },
    };

    await writeResult(join(repeatDir, "result.json"), result);
    return result;
  } finally {
    if (process.env.METABENCH_KEEP_WORKSPACE !== "1") {
      await workspace.cleanup();
    }
  }
}

async function acquireReferencePerf(
  opts: OrchestratorOptions,
  track: Track,
  loaded: LoadedManifest,
  resultDir: string,
  dockerEnabled: boolean,
  dockerCfg: DockerConfig | undefined,
  image: DockerImageIdentity | undefined,
): Promise<{ perf: PerfResultJson; cached: boolean; measuredAt: string }> {
  const referenceWorkspace = join(loaded.dir, "reference", track.id);
  // In docker mode perf depends on the image, not the host CPU/OS — key the
  // cache on the image identity; otherwise on the host fingerprint.
  const envFp = dockerEnabled && image ? imageFingerprint(image) : hostFingerprint();
  const refSha = await fingerprintReferenceWorkspace(referenceWorkspace);
  const cacheKey = {
    suite: loaded.manifest.suite,
    task: loaded.manifest.task,
    track: track.id,
    referenceSha: refSha,
    envFingerprint: envFp,
  };

  if (!opts.rebenchReference) {
    const cached = await lookupReferencePerf(cacheKey);
    if (cached) {
      process.stderr.write(`[metabench] reference perf cache hit (measured ${cached.measured_at})\n`);
      return { perf: cached.perf, cached: true, measuredAt: cached.measured_at };
    }
  }

  process.stderr.write(`[metabench] measuring reference perf (this can take a while on first run)\n`);
  const outPath = join(resultDir, "perf-reference.json");
  // MiningKit (the Apple-only Swift reference) lives at an environment-specific
  // host path and is never baked into the core. Pass it through only when the
  // operator set it; if a reference command actually needs it and it is unset,
  // that command fails loudly (see mining/*/perf/run-reference-perf.sh).
  const miningkitHost = process.env.METABENCH_MININGKIT_PATH;
  const extraEnv: Record<string, string> = miningkitHost
    ? { METABENCH_MININGKIT_PATH: miningkitHost }
    : {};
  const exec = await execStage(
    { loaded, dockerEnabled, dockerCfg, image, hostWorkspaceDir: referenceWorkspace, isReference: true },
    track.reference.perf_command,
    outPath,
    extraEnv,
    20 * 60 * 1000,
  );
  const perf = await parseOutput(outPath, exec, PerfResultSchema, "reference perf");
  const measuredAt = new Date().toISOString();
  await storeReferencePerf(cacheKey, perf, track.reference.perf_cache_ttl_seconds);
  return { perf, cached: false, measuredAt };
}

function adapterRunCostWithClaim(r: AdapterRunResult, claim: AgentClaim): RunResult["run_cost"] {
  let exit = r.exitReason;
  // Promote a successful adapter run to agent_error if the contract is missing
  // or invalid — measurement cannot proceed without it.
  if (exit === "success" && !claim.contract_valid) {
    exit = "agent_error";
  }
  return {
    wall_clock_seconds: r.wallClockSeconds,
    tokens_in: r.tokensIn,
    tokens_out: r.tokensOut,
    cache_read_tokens: r.cacheReadTokens,
    cache_creation_tokens: r.cacheCreationTokens,
    cost_usd: r.costUsd,
    exit_reason: exit,
  };
}

async function evaluateAgentClaim(
  adapterResult: AdapterRunResult,
  diff: WorkspaceDiff,
  workspaceDir: string,
  repeatDir: string,
): Promise<AgentClaim> {
  const errors = [...(adapterResult.completionErrors ?? [])];
  if (!adapterResult.completion) {
    return {
      contract_present: false,
      contract_valid: false,
      errors: errors.length > 0 ? errors : ["agent did not emit a completion contract"],
      implementations: [],
      files_unverified: [],
    };
  }

  const contract = adapterResult.completion;
  const claimed = contract.implementations.map((i) => ({
    language: i.language,
    file: i.file,
    ...(i.symbol ? { symbol: i.symbol } : {}),
    ...(i.module ? { module: i.module } : {}),
    ...(i.description ? { description: i.description } : {}),
  }));

  const writtenSet = new Set([...diff.added, ...diff.modified]);
  const unverified: string[] = [];
  for (const impl of contract.implementations) {
    let onDisk = false;
    try {
      onDisk = (await stat(join(workspaceDir, impl.file))).isFile();
    } catch {
      onDisk = false;
    }
    if (!onDisk) {
      errors.push(`declared file does not exist: ${impl.file}`);
      unverified.push(impl.file);
      continue;
    }
    if (!writtenSet.has(impl.file)) {
      errors.push(`declared file was not added or modified by the agent: ${impl.file}`);
      unverified.push(impl.file);
    }
  }

  const contractValid = unverified.length === 0 && errors.length === 0;

  await writeFile(
    join(repeatDir, "completion.json"),
    JSON.stringify(contract, null, 2) + "\n",
    "utf8",
  );

  return {
    contract_present: true,
    contract_valid: contractValid,
    errors,
    implementations: claimed,
    files_unverified: unverified,
    ...(contract.notes ? { notes: contract.notes } : {}),
  };
}

interface CommandExecCtx {
  loaded: LoadedManifest;
  dockerEnabled: boolean;
  dockerCfg: DockerConfig | undefined;
  image: DockerImageIdentity | undefined;
  hostWorkspaceDir: string; // provisioned agent workspace OR reference dir
  isReference: boolean;
}

// Single execution seam shared by test, perf, and reference perf. The host
// branch is byte-for-byte today's behavior; the docker branch runs the same
// command inside the per-benchmark image with fixed mount points.
async function execStage(
  ctx: CommandExecCtx,
  commandTemplate: string,
  outPath: string,
  extraEnv: Record<string, string>, // e.g. METABENCH_COMPLETION, METABENCH_MININGKIT_PATH
  timeoutMs: number,
): Promise<ExecResult> {
  if (!ctx.dockerEnabled || !ctx.image) {
    // HOST PATH — byte-for-byte identical to today.
    const cmd = expandCommand(commandTemplate, {
      workspace: ctx.hostWorkspaceDir,
      reference_workspace: ctx.hostWorkspaceDir,
    });
    const env: Record<string, string> = {
      METABENCH_OUT: outPath,
      METABENCH_WORKSPACE: ctx.hostWorkspaceDir,
      ...extraEnv,
    };
    return runShell(cmd, { cwd: ctx.loaded.dir, env, timeoutMs });
  }

  // DOCKER PATH
  const C_WS = "/workspace";
  const C_BENCH = "/benchmark";
  const C_SHARED = "/_shared";
  const C_OUT_DIR = "/out";
  const C_OUT = join(C_OUT_DIR, basename(outPath));

  const cmd = expandCommand(commandTemplate, { workspace: C_WS, reference_workspace: C_WS });

  const mounts: DockerMount[] = [
    { host: ctx.hostWorkspaceDir, container: C_WS, readonly: false },
    { host: ctx.loaded.dir, container: C_BENCH, readonly: true },
    { host: join(dirname(ctx.loaded.dir), "_shared"), container: C_SHARED, readonly: true },
    { host: dirname(outPath), container: C_OUT_DIR, readonly: false },
  ];

  const env: Record<string, string> = {
    METABENCH_OUT: C_OUT,
    METABENCH_WORKSPACE: C_WS,
  };

  // Rewrite host-path env values to in-container mount points.
  for (const [k, v] of Object.entries(extraEnv)) {
    if (k === "METABENCH_MININGKIT_PATH") {
      mounts.push({ host: v, container: "/miningkit", readonly: true });
      env[k] = "/miningkit";
    } else if (k === "METABENCH_COMPLETION") {
      env[k] = join(C_OUT_DIR, basename(v)); // completion.json lives in the same repeatDir as outPath
    } else {
      env[k] = v;
    }
  }

  // Forward perf-tuning knobs (METABENCH_PERF_*, METABENCH_RX_JIT) from the host
  // env into the container. The host path inherits process.env automatically (see
  // exec() in util/exec.ts); `docker run` only sees what we pass via -e.
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && (k.startsWith("METABENCH_PERF_") || k === "METABENCH_RX_JIT")) {
      env[k] = v;
    }
  }

  // Manifest-declared extra mounts (resolve relative host paths against the benchmark dir).
  for (const m of ctx.dockerCfg!.mounts) {
    mounts.push({
      host: m.host.startsWith("/") ? m.host : resolve(ctx.loaded.dir, m.host),
      container: m.container,
      readonly: m.readonly,
    });
  }

  return runInContainer(
    {
      benchmarkDir: ctx.loaded.dir,
      command: cmd,
      mounts,
      env,
      workdir: C_BENCH,
      runArgs: ctx.dockerCfg!.run_args,
      timeoutMs,
    },
    ctx.image,
  );
}

async function runTestCommand(
  track: Track,
  workspaceDir: string,
  _benchmarkDir: string,
  outPath: string,
  completionPath: string | undefined,
  loaded: LoadedManifest,
  dockerEnabled: boolean,
  dockerCfg: DockerConfig | undefined,
  image: DockerImageIdentity | undefined,
) {
  const extraEnv: Record<string, string> = {};
  if (completionPath) extraEnv.METABENCH_COMPLETION = completionPath;
  const exec = await execStage(
    { loaded, dockerEnabled, dockerCfg, image, hostWorkspaceDir: workspaceDir, isReference: false },
    track.test_command,
    outPath,
    extraEnv,
    30 * 60 * 1000,
  );
  return await parseOutput(outPath, exec, TestResultSchema, "test");
}

async function runPerfCommand(
  track: Track,
  workspaceDir: string,
  _benchmarkDir: string,
  outPath: string,
  completionPath: string | undefined,
  loaded: LoadedManifest,
  dockerEnabled: boolean,
  dockerCfg: DockerConfig | undefined,
  image: DockerImageIdentity | undefined,
) {
  const extraEnv: Record<string, string> = {};
  if (completionPath) extraEnv.METABENCH_COMPLETION = completionPath;
  const exec = await execStage(
    { loaded, dockerEnabled, dockerCfg, image, hostWorkspaceDir: workspaceDir, isReference: false },
    track.perf_command,
    outPath,
    extraEnv,
    15 * 60 * 1000,
  );
  return await parseOutput(outPath, exec, PerfResultSchema, "perf");
}

async function parseOutput<T extends { safeParse: (v: unknown) => { success: boolean; data?: any; error?: any } }>(
  outPath: string,
  exec: ExecResult,
  schema: T,
  label: string,
): Promise<any> {
  let raw: string;
  try {
    raw = await readFile(outPath, "utf8");
  } catch {
    throw new Error(
      `${label} runner did not write ${outPath}.\nstdout:\n${exec.stdout}\nstderr:\n${exec.stderr}`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `${label} runner produced invalid JSON at ${outPath}: ${(err as Error).message}\nraw:\n${raw}`,
    );
  }
  const result = schema.safeParse(parsed);
  if (!result.success) {
    throw new Error(
      `${label} runner JSON did not match schema at ${outPath}: ${JSON.stringify(result.error, null, 2)}`,
    );
  }
  return result.data;
}

function expandCommand(template: string, vars: Record<string, string>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (_, k) => {
    const v = vars[k];
    if (v === undefined) throw new Error(`Unknown command variable: {{${k}}}`);
    return v;
  });
}

// Docker tag safety; suite/task are already lowercase slugs, so this is defensive.
function sanitizeTag(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9._:/-]/g, "-");
}

async function fileSha(path: string): Promise<string> {
  const buf = await readFile(path);
  return createHash("sha256").update(buf).digest("hex");
}
