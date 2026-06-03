import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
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
import { deriveInputsFile } from "./inputs.js";
import { generateInputs } from "./generate-inputs.js";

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
  // The agent's code runs in `image`; the reference (which may legitimately bake
  // the answer) is built into `referenceImage` — a distinct multi-stage target
  // when the benchmark declares one, otherwise the same image (benchmarks that do
  // not bake a reference).
  let image: DockerImageIdentity | undefined;
  let referenceImage: DockerImageIdentity | undefined;
  if (dockerEnabled) {
    await ensureDockerAvailable();
    const stem = `metabench-${manifest.suite}-${manifest.task}`;
    if (dockerCfg!.target || dockerCfg!.reference_target) {
      image = await buildImage(
        loaded.dir,
        dockerCfg!.dockerfile,
        sanitizeTag(`${stem}:${dockerCfg!.target ?? "agent"}`),
        dockerCfg!.build_args,
        dockerCfg!.target,
      );
      referenceImage = dockerCfg!.reference_target
        ? await buildImage(
            loaded.dir,
            dockerCfg!.dockerfile,
            sanitizeTag(`${stem}:${dockerCfg!.reference_target}`),
            dockerCfg!.build_args,
            dockerCfg!.reference_target,
          )
        : image;
    } else {
      const ref = sanitizeTag(dockerCfg!.image ?? `${stem}:latest`);
      image = await buildImage(loaded.dir, dockerCfg!.dockerfile, ref, dockerCfg!.build_args);
      referenceImage = image;
    }
  }

  // Reference perf is shared across all repeats (the agent doesn't influence it).
  // Compute once, reuse for every repeat's RunResult. It runs in referenceImage,
  // where the agent's code never executes.
  const referencePerf = await acquireReferencePerf(
    opts,
    track,
    loaded,
    resultDir,
    dockerEnabled,
    dockerCfg,
    referenceImage,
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
      referenceImage,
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
  referenceImage: DockerImageIdentity | undefined;
}

async function runOnce(opts: RunOnceOptions): Promise<RunResult> {
  const { loaded, adapter, track, repeatDir, referencePerf, dockerEnabled, dockerCfg, image, referenceImage } = opts;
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

    // Isolated model: the agent's code runs in a sandbox with no reference and no
    // expected outputs (respond), then a separate trusted step compares against
    // the fixtures (judge). Legacy model: a single test_command that both runs the
    // agent's code and judges it — only safe when no answers are present.
    const isolated = !!(track.respond_command && track.judge_command);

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
    } else if (isolated) {
      testJson = await runRespondJudge(
        track,
        workspace.workDir,
        repeatDir,
        testRawPath,
        loaded,
        dockerEnabled,
        dockerCfg,
        image,
        referenceImage,
      );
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

    let perfJson;
    if (isolated && skipReason) {
      perfJson = { hashes_per_second: 0, wall_clock_seconds: 0, threads: 1, duration_seconds: 0 };
    } else if (isolated) {
      perfJson = await runIsolatedPerf(
        track,
        workspace.workDir,
        perfRawPath,
        loaded,
        dockerEnabled,
        dockerCfg,
        image,
      );
    } else {
      perfJson = await runPerfCommand(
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
    }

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
  referenceImage: DockerImageIdentity | undefined,
): Promise<{ perf: PerfResultJson; cached: boolean; measuredAt: string }> {
  const referenceWorkspace = join(loaded.dir, "reference", track.id);
  // In docker mode perf depends on the image, not the host CPU/OS — key the
  // cache on the reference image identity; otherwise on the host fingerprint.
  const envFp = dockerEnabled && referenceImage ? imageFingerprint(referenceImage) : hostFingerprint();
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
    {
      loaded,
      dockerEnabled,
      dockerCfg,
      image: referenceImage,
      hostWorkspaceDir: referenceWorkspace,
      isReference: true,
      networkNone: true,
    },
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
  // Isolation profile. Defaults reproduce the original behavior (workspace +
  // _shared + benchmark all mounted, no masking, network on). The respond/perf
  // steps tighten these so the agent's code runs with NO reference and NO answers.
  mountWorkspace?: boolean; // mount the workspace at /workspace (default true)
  mountShared?: boolean;    // mount the suite _shared/ (incl. fixtures) at /_shared (default true)
  maskReference?: boolean;  // overlay an empty dir at /benchmark/reference (default false)
  networkNone?: boolean;    // add --network=none (default false)
  inputsFile?: string;      // host path; mounted RO and exposed as METABENCH_INPUTS
}

// Empty directory mounted over /benchmark/reference to hide the reference from
// containers that run the agent's code. Created once, reused (it stays empty).
let _emptyMaskDir: Promise<string> | undefined;
function emptyMaskDir(): Promise<string> {
  if (!_emptyMaskDir) {
    const p = join(tmpdir(), "metabench-empty-mask");
    _emptyMaskDir = mkdir(p, { recursive: true }).then(() => p);
  }
  return _emptyMaskDir;
}

// Single execution seam shared by every stage. With default flags the docker
// branch reproduces the original mount set; the isolation flags let the respond
// and agent-perf steps run the agent's code in a sandbox with no reference and no
// expected outputs. The host branch (--no-docker) has no isolation guarantee.
async function execStage(
  ctx: CommandExecCtx,
  commandTemplate: string,
  outPath: string,
  extraEnv: Record<string, string>, // e.g. METABENCH_COMPLETION, METABENCH_RESPONSES, METABENCH_MININGKIT_PATH
  timeoutMs: number,
): Promise<ExecResult> {
  const mountWorkspace = ctx.mountWorkspace ?? true;
  const mountShared = ctx.mountShared ?? true;
  const maskReference = ctx.maskReference ?? false;
  const networkNone = ctx.networkNone ?? false;

  if (!ctx.dockerEnabled || !ctx.image) {
    // HOST PATH — no container isolation (use docker for the isolation guarantee).
    const cmd = expandCommand(commandTemplate, {
      workspace: ctx.hostWorkspaceDir,
      reference_workspace: ctx.hostWorkspaceDir,
    });
    const env: Record<string, string> = {
      METABENCH_OUT: outPath,
      METABENCH_WORKSPACE: ctx.hostWorkspaceDir,
      ...(ctx.inputsFile ? { METABENCH_INPUTS: ctx.inputsFile } : {}),
      ...extraEnv,
    };
    return runShell(cmd, { cwd: ctx.loaded.dir, env, timeoutMs });
  }

  // DOCKER PATH
  const C_WS = "/workspace";
  const C_BENCH = "/benchmark";
  const C_SHARED = "/_shared";
  const C_OUT_DIR = "/out";
  const C_INPUTS_DIR = "/inputs";
  const C_OUT = join(C_OUT_DIR, basename(outPath));

  const cmd = expandCommand(commandTemplate, { workspace: C_WS, reference_workspace: C_WS });

  const mounts: DockerMount[] = [
    { host: ctx.loaded.dir, container: C_BENCH, readonly: true },
    { host: dirname(outPath), container: C_OUT_DIR, readonly: false },
  ];
  if (mountWorkspace) {
    mounts.unshift({ host: ctx.hostWorkspaceDir, container: C_WS, readonly: false });
  }
  if (mountShared) {
    mounts.push({ host: join(dirname(ctx.loaded.dir), "_shared"), container: C_SHARED, readonly: true });
  }
  if (maskReference) {
    mounts.push({ host: await emptyMaskDir(), container: join(C_BENCH, "reference"), readonly: true });
  }

  const env: Record<string, string> = { METABENCH_OUT: C_OUT };
  if (mountWorkspace) env.METABENCH_WORKSPACE = C_WS;
  if (ctx.inputsFile) {
    const inPath = join(C_INPUTS_DIR, basename(ctx.inputsFile));
    mounts.push({ host: ctx.inputsFile, container: inPath, readonly: true });
    env.METABENCH_INPUTS = inPath;
  }

  // Rewrite host-path env values to in-container mount points.
  for (const [k, v] of Object.entries(extraEnv)) {
    if (k === "METABENCH_MININGKIT_PATH") {
      mounts.push({ host: v, container: "/miningkit", readonly: true });
      env[k] = "/miningkit";
    } else if (k === "METABENCH_COMPLETION" || k === "METABENCH_RESPONSES" || k === "METABENCH_TRUTH") {
      env[k] = join(C_OUT_DIR, basename(v)); // these live in the repeat dir, mounted at /out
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

  const runArgs = [...(ctx.dockerCfg!.run_args ?? []), ...(networkNone ? ["--network=none"] : [])];

  return runInContainer(
    {
      benchmarkDir: ctx.loaded.dir,
      command: cmd,
      mounts,
      env,
      workdir: C_BENCH,
      runArgs,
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
    track.test_command!, // legacy path is only reached when test_command is defined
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

// Isolated correctness: respond (agent code, sandboxed) -> judge (trusted compare).
// Two correctness sources, selected by track.reference.oracle_command:
//   - fixtures-compare (default): judge compares respond outputs to the committed
//     expected_hex over an inputs-only view of the canonical fixtures.
//   - reference-as-oracle (when oracle_command is set): inputs are SEEDED and
//     per-run-random (curated edge vectors preserved + fuzz vectors), the trusted
//     REFERENCE runs over those SAME inputs in the reference image to produce the
//     truth, and judge compares respond outputs to that truth by position. This
//     defeats hardcoded constants, precomputed lookup tables, and memorized
//     canonical vectors — the agent cannot predict the inputs.
// Either way the respond step is byte-for-byte identical: it just consumes the
// inputs.json it is handed; it never sees expected, truth, or the seed.
async function runRespondJudge(
  track: Track,
  workspaceDir: string,
  repeatDir: string,
  testOutPath: string,
  loaded: LoadedManifest,
  dockerEnabled: boolean,
  dockerCfg: DockerConfig | undefined,
  image: DockerImageIdentity | undefined,
  referenceImage: DockerImageIdentity | undefined,
) {
  const fixturesPath = join(dirname(loaded.dir), "_shared", "parity-fixtures.json");
  const inputsPath = join(repeatDir, "inputs.json");
  const outputsPath = join(repeatDir, "outputs.json");

  if (track.reference.oracle_command) {
    // 1. Generate SEEDED, per-run-random inputs (host-side). generateInputs writes
    // an expected-free inputs.json; the agent receives those inputs but never the
    // seed that produced them — the seed record (inputs-seed.json) is written only
    // AFTER respond returns (step 3), so it is absent from the /out mount (which is
    // repeatDir) while the agent's code runs. A missing/zero/negative fuzz count
    // falls back to the default 16 so the anti-hardcoding guard can never be
    // silently disabled by config.
    const seed = randomBytes(16).toString("hex");
    const parsedFuzz = Number.parseInt(process.env.METABENCH_FUZZ_VECTORS ?? "", 10);
    const fuzzPerGroup = Number.isFinite(parsedFuzz) && parsedFuzz >= 1 ? parsedFuzz : 16;
    const meta = await generateInputs(
      fixturesPath,
      inputsPath,
      seed,
      fuzzPerGroup,
      track.algorithm ? [track.algorithm] : undefined,
    );
    process.stderr.write(
      `[metabench] oracle: seed=${seed} inputs_sha256=${meta.sha256} vectors=${meta.count}\n`,
    );

    // 2. Respond — isolated: runs the agent's code with NO reference, NO answers.
    const respondExec = await execStage(
      {
        loaded,
        dockerEnabled,
        dockerCfg,
        image,
        hostWorkspaceDir: workspaceDir,
        isReference: false,
        mountWorkspace: true,
        mountShared: false,
        maskReference: true,
        networkNone: true,
        inputsFile: inputsPath,
      },
      track.respond_command!,
      outputsPath,
      {},
      30 * 60 * 1000,
    );
    try {
      await stat(outputsPath);
    } catch {
      throw new Error(
        `respond step did not write ${outputsPath}.\nstdout:\n${respondExec.stdout}\nstderr:\n${respondExec.stderr}`,
      );
    }

    // 3. Record the seed + input digest for reproducibility/audit — only now that
    // respond has finished, so the agent sandbox (repeatDir is its /out mount) never
    // observed it.
    await writeFile(
      join(repeatDir, "inputs-seed.json"),
      JSON.stringify(
        { seed, count: meta.count, inputs_sha256: meta.sha256, generated_at: new Date().toISOString() },
        null,
        2,
      ) + "\n",
      "utf8",
    );

    // 4. Oracle — trusted: the REFERENCE workspace computes truth over the SAME
    // inputs.json in the reference image. The agent workspace is NEVER mounted
    // here; agent code never executes in the reference image.
    const truthPath = join(repeatDir, "truth.json");
    const miningkitHost = process.env.METABENCH_MININGKIT_PATH;
    const oracleExtraEnv: Record<string, string> = miningkitHost
      ? { METABENCH_MININGKIT_PATH: miningkitHost }
      : {};
    const oracleExec = await execStage(
      {
        loaded,
        dockerEnabled,
        dockerCfg,
        image: referenceImage,
        hostWorkspaceDir: join(loaded.dir, "reference", track.id),
        isReference: true,
        mountWorkspace: true,
        mountShared: false,
        maskReference: false,
        networkNone: true,
        inputsFile: inputsPath,
      },
      track.reference.oracle_command,
      truthPath,
      oracleExtraEnv,
      30 * 60 * 1000,
    );
    try {
      await stat(truthPath);
    } catch {
      throw new Error(
        `oracle step did not write ${truthPath}.\nstdout:\n${oracleExec.stdout}\nstderr:\n${oracleExec.stderr}`,
      );
    }

    // 5. Judge — trusted: compares respond outputs to the reference truth by
    // position; NO workspace mounted, so the agent's code never runs alongside it.
    const judgeExec = await execStage(
      {
        loaded,
        dockerEnabled,
        dockerCfg,
        image,
        hostWorkspaceDir: workspaceDir,
        isReference: false,
        mountWorkspace: false,
        mountShared: true,
        maskReference: false,
      },
      track.judge_command!,
      testOutPath,
      { METABENCH_RESPONSES: outputsPath, METABENCH_TRUTH: truthPath },
      10 * 60 * 1000,
    );
    return await parseOutput(testOutPath, judgeExec, TestResultSchema, "judge");
  }

  // Default fixtures-compare path (unchanged).
  // 1. Derive an inputs-only fixtures view (expected stripped) on the host.
  await deriveInputsFile(fixturesPath, inputsPath);

  // 2. Respond — isolated: runs the agent's code with NO reference, NO answers.
  const respondExec = await execStage(
    {
      loaded,
      dockerEnabled,
      dockerCfg,
      image,
      hostWorkspaceDir: workspaceDir,
      isReference: false,
      mountWorkspace: true,
      mountShared: false,
      maskReference: true,
      networkNone: true,
      inputsFile: inputsPath,
    },
    track.respond_command!,
    outputsPath,
    {},
    30 * 60 * 1000,
  );
  try {
    await stat(outputsPath);
  } catch {
    throw new Error(
      `respond step did not write ${outputsPath}.\nstdout:\n${respondExec.stdout}\nstderr:\n${respondExec.stderr}`,
    );
  }

  // 3. Judge — trusted: compares outputs to the fixtures; NO workspace mounted, so
  // the agent's code never runs alongside the answer key.
  const judgeExec = await execStage(
    {
      loaded,
      dockerEnabled,
      dockerCfg,
      image,
      hostWorkspaceDir: workspaceDir,
      isReference: false,
      mountWorkspace: false,
      mountShared: true,
      maskReference: false,
    },
    track.judge_command!,
    testOutPath,
    { METABENCH_RESPONSES: outputsPath },
    10 * 60 * 1000,
  );
  return await parseOutput(testOutPath, judgeExec, TestResultSchema, "judge");
}

// Agent perf, isolated: same sandbox as respond (no reference, no answers). The
// perf driver only feeds a public canonical input and times — it is not an answer.
async function runIsolatedPerf(
  track: Track,
  workspaceDir: string,
  outPath: string,
  loaded: LoadedManifest,
  dockerEnabled: boolean,
  dockerCfg: DockerConfig | undefined,
  image: DockerImageIdentity | undefined,
) {
  const exec = await execStage(
    {
      loaded,
      dockerEnabled,
      dockerCfg,
      image,
      hostWorkspaceDir: workspaceDir,
      isReference: false,
      mountWorkspace: true,
      mountShared: false,
      maskReference: true,
      networkNone: true,
    },
    track.perf_command,
    outPath,
    {},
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
