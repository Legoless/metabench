import { createHash } from "node:crypto";
import { copyFile, cp, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { composeHarnessPrompt, completionContractExample } from "../adapters/completion.js";
import { LaunchCleanupError } from "../adapters/launch.js";
import { SecretRegistry, sanitizeDirectory } from "../adapters/secrets.js";
import type { HarnessAdapter, AdapterRunResult } from "../adapters/types.js";
import { requireAdapterSettings } from "../adapters/effort.js";
import { harnessCliType } from "../adapters/harness-images.js";
import { findBenchmarkRoots, resolveBenchmark } from "../benchmarks/discovery.js";
import {
  findInstruction,
  resolveDockerBuildContexts,
  resolveDockerConfig,
  resolveNetworkPolicy,
  type DockerConfig,
  type LoadedManifest,
  type ResolvedNetworkPolicy,
  type Instruction,
} from "../benchmarks/manifest.js";
import { writePromptSnapshot } from "../benchmarks/prompt.js";
import { summarize, type RunSummary } from "../results/aggregate.js";
import { isPreservedWorkspace } from "../results/report.js";
import {
  TestResultSchema,
  type AgentClaim,
  type HarnessPluginProvenance,
  type HarnessExecutionSettings,
  type RunArtifact,
  type TestResultJson,
  type RunResult,
} from "../results/schema.js";
import {
  joinRunAndJudge,
  readRunArtifact,
  writeJudgeArtifact,
  writeJsonAtomic,
  writeRunArtifact,
} from "../results/writer.js";
import { generateRunId, hostInfo } from "../util/env.js";
import { metabenchPackageRoot } from "../util/metabench-paths.js";
import { exec, type ExecResult } from "../util/exec.js";
import {
  benchmarkImageTag,
  buildImage,
  createWorkspaceImage,
  ensureDockerAvailable,
  ephemeralImageTag,
  prepareBenchmarkImage,
  removeImage,
  runInContainer,
  type DockerImageIdentity,
} from "./docker.js";
import {
  verifyJudgeDeterminism,
  agentTimeoutMs,
  assertStageExit,
  parseOutput,
  planStage,
  StageError,
  stageTimeoutMs,
  type StageIsolation,
} from "./stage.js";
import {
  copyAgentWorkspace,
  diffWorkspace,
  prepareContainedDestinationFile,
  provisionWorkspace,
  resolveContainedRegularFile,
  snapshotDirectory,
  type ProvisionedWorkspace,
  type WorkspaceDiff,
} from "./workspace.js";
import { forgetCleanupArtifact, journalCleanupArtifact, keepContainers } from "./cleanup.js";
import { materializeRepo, type MaterializedRepo } from "./repo.js";
import { shouldIgnore } from "./ignore.js";
import { writeInputsOnlyFixtures } from "./answers.js";
import { buildAllowlist } from "./network-allowlist.js";
import { countDenied, startEgressGateway, type EgressGateway } from "./docker-network.js";
import { type PricingTable } from "../results/pricing.js";
import { loadPricingTable } from "../results/pricing-file.js";

const cliType = (name: string): { type?: string } => {
  const type = harnessCliType(name);
  return type ? { type } : {};
};

export interface OrchestratorOptions {
  loaded: LoadedManifest;
  adapter: HarnessAdapter;
  instructionId?: string;
  resultsRoot: string;
  metabenchVersion: string;
  repeat: number;
  // Checked between repeats: when it returns true no further repeats are
  // started (SIGINT/SIGTERM abort). In-flight cleanup still runs.
  shouldStop?: () => boolean;
  // Fires after run.json is written with harness spend, before the judge
  // starts, so weekly usage can snapshot without waiting on grading.
  onHarnessComplete?: (run: RunArtifact) => Promise<void>;
  // Save the harness output and leave grading to a later `metabench grade`.
  skipJudge?: boolean;
}

export interface RepeatedResult {
  summary?: RunSummary;
  runs: RunResult[];
  resultDir: string;
  // Every repeat finished the harness and grading was left for later.
  judgeDeferred?: boolean;
}

export class RunAbortedError extends Error {
  constructor() {
    super("run aborted before any repeat completed — nothing to summarize");
    this.name = "RunAbortedError";
  }
}

// Everything a stage needs to know about how this run executes. Built once in
// runBenchmark and threaded as a single value instead of positional params.
interface RunCtx {
  loaded: LoadedManifest;
  instruction: Instruction;
  agentTimeoutMs: number;
  dockerCfg: DockerConfig;
  image: DockerImageIdentity;          // benchmark image: agent-image base (Room A) + grading container (Room B)
  // Agent-phase network policy + the live egress gateway (present only when the
  // policy is restricted; the gateway runs for the whole repeat loop).
  netPolicy: ResolvedNetworkPolicy;
  containerize: boolean; // agent runs in a container (restricted egress OR sandbox)
  gateway: EgressGateway | undefined;
  networkDns: string | undefined; // optional black-hole DNS for the agent container
  pricing: PricingTable; // for the independently-computed cost
  skipJudge: boolean;
}

// Results (and the proxy audit log) written inside the fingerprinted benchmark
// dir or its suite _shared would fail every repeat's tamper check.
export function assertResultsOutsideBenchmark(benchmarkDir: string, resultsDir: string): void {
  const resultsRoot = resolve(resultsDir);
  for (const fingerprinted of [benchmarkDir, join(dirname(benchmarkDir), "_shared")]) {
    const inside = relative(resolve(fingerprinted), resultsRoot);
    if (inside === "" || (inside !== ".." && !inside.startsWith(`..${sep}`) && !isAbsolute(inside))) {
      throw new Error(
        `results dir ${resultsRoot} is inside ${fingerprinted}; results written there fail the ` +
          `benchmark tamper check on every repeat. Pass --results-dir outside the benchmark directory.`,
      );
    }
  }
}

// One answer-free benchmark image serves both roles: the base the agent image
// snaps its CLI onto (Room A), and the image grading runs in (Room B, this same
// image, no CLI). It is named metabench-benchmark-<benchmark> (unless the
// manifest pins an explicit docker.image tag). Build time is paid once.
async function openBenchmarkImage(
  loaded: LoadedManifest,
  instruction: Instruction,
): Promise<{ dockerCfg: DockerConfig; image: DockerImageIdentity; benchmarkSlug: string }> {
  const { manifest } = loaded;
  const dockerCfg = resolveDockerConfig(manifest, instruction);
  await ensureDockerAvailable();
  const benchmarkSlug = `${manifest.suite}-${manifest.id}`;
  const finalImageRef = benchmarkImageTag(dockerCfg.image, benchmarkSlug);
  const baseImage: DockerImageIdentity = await buildImage(
    loaded.dir,
    dockerCfg.dockerfile,
    dockerCfg.prepare ? benchmarkImageTag(undefined, `${benchmarkSlug}-base`) : finalImageRef,
    dockerCfg.build_args,
    dockerCfg.target,
    resolveDockerBuildContexts(loaded.dir, dockerCfg.build_contexts),
  );
  let image: DockerImageIdentity = baseImage;
  if (dockerCfg.prepare) {
    if (instruction.workspace.type !== "filesystem") {
      throw new Error("docker.prepare requires a filesystem workspace");
    }
    image = await prepareBenchmarkImage(
      baseImage,
      join(loaded.dir, instruction.workspace.path),
      finalImageRef,
      dockerCfg.prepare,
    );
  }
  return { dockerCfg, image, benchmarkSlug };
}

export async function runBenchmark(opts: OrchestratorOptions): Promise<RepeatedResult> {
  const { loaded, adapter } = opts;
  requireAdapterSettings(adapter);
  const { manifest } = loaded;
  const instruction = findInstruction(manifest, opts.instructionId);
  const resolvedAgentTimeoutMs = agentTimeoutMs(instruction);
  const runId = generateRunId();

  assertResultsOutsideBenchmark(loaded.dir, opts.resultsRoot);

  const resultDir = join(opts.resultsRoot, runId, manifest.suite, manifest.id);
  await mkdir(resultDir, { recursive: true });

  // Agent-phase network policy. Real harnesses are containerized even for open
  // egress; restricted modes add the hostname-allowlisting egress gateway on top.
  const netPolicy = resolveNetworkPolicy(manifest, instruction);
  const containerize = !adapter.trusted;
  const networkDns = process.env.METABENCH_NETWORK_DNS?.trim() || undefined;
  const { dockerCfg, image, benchmarkSlug } = await openBenchmarkImage(loaded, instruction);

  const ctx: RunCtx = {
    loaded,
    instruction,
    agentTimeoutMs: resolvedAgentTimeoutMs,
    dockerCfg,
    image,
    netPolicy,
    containerize,
    gateway: undefined,
    networkDns,
    pricing: loadPricingTable(process.env),
    skipJudge: opts.skipJudge === true,
  };

  // Provenance, computed once per run: Metabench's own commit (best effort), a
  // content fingerprint of the benchmark dir (also the tamper
  // baseline for every repeat), the manifest sha, and the harness version.
  const metabenchCommit = await metabenchCommitSha();
  const benchmarkFingerprint = await fingerprintBenchmarkContext(loaded);
  const manifestSha = await fileSha(loaded.manifestPath);
  // One registry spans setup and every repeat so shared artifacts are scrubbed
  // with every credential discovered during the run.
  const secrets = new SecretRegistry();
  // describe() runs once, OUTSIDE the timed loop. Pass the network mode plus the
  // benchmark's agent-stage image so a containerized harness layers its CLI onto
  // that image (the composed "agent" image) and synthesizes its config dir here —
  // not charged to a repeat's measured cost. Grading reuses `image` without the CLI.
  let harnessVersion: string;
  try {
    harnessVersion = (
      await adapter.describe({
        network: { mode: netPolicy.mode, sandbox: containerize },
        agentImage: image,
        benchmarkSlug,
      })
    ).version;
  } catch (error) {
    try {
      await adapter.dispose?.();
    } catch {
      throw new AggregateError(
        [error, new Error("harness credential-home cleanup failed after setup error")],
        "harness setup and credential-home cleanup both failed",
      );
    }
    throw error;
  }

  // Materialize the optional workspace git repo ONCE on the host (clone +
  // checkout + history erasure), then hand the same checkout to every repeat —
  // cloning per repeat would re-hit the network and redo history erasure for no
  // benefit. Each repeat still gets an independent copy (see provisionWorkspace).
  // repoCacheDir is assigned INSIDE the try so the finally also reaps a clone that
  // failed partway through materialization (it would otherwise orphan a tmpdir).
  let materializedRepo: MaterializedRepo | undefined;
  let repoCacheDir: string | undefined;
  const runs: RunResult[] = [];
  let deferredCount = 0;
  let executionError: unknown;
  const cleanupErrors: unknown[] = [];
  try {
    // Bring up the restricted egress gateway once for the whole repeat loop. It
    // applies only to real, containerized harnesses; trusted adapters do not run
    // agent CLIs and remain host-side.
    if (ctx.containerize && netPolicy.mode !== "open") {
      const allow = buildAllowlist(netPolicy, adapter.name, process.env);
      ctx.gateway = await startEgressGateway({ runId, allow, auditLogDir: resultDir });
      process.stderr.write(
        `[metabench] egress gateway up: mode=${netPolicy.mode}, ${allow.length} allowed host(s), ` +
          `network=${ctx.gateway.networkName}\n`,
      );
    }

    if (instruction.workspace.type === "git") {
      repoCacheDir = join(tmpdir(), `metabench-${runId}-repo-src`);
      // Journaled: a clone can hold a tokenized origin URL until set-url runs,
      // so a hard kill mid-clone must not strand it.
      journalCleanupArtifact({ kind: "path", ref: repoCacheDir, action: "remove" });
      if (instruction.workspace.history === "keep") {
        process.stderr.write(
          "[metabench] WARNING: workspace.history=keep — full git history is exposed to the " +
            "agent, which can mine prior commits for the answer; this defeats the anti-cheat " +
            'guarantee. Results are flagged execution.workspace_repo.history="keep".\n',
        );
      }
      materializedRepo = await materializeRepo({
        source: instruction.workspace.source,
        ...(instruction.workspace.ref ? { ref: instruction.workspace.ref } : {}),
        history: instruction.workspace.history,
        destDir: repoCacheDir,
        benchmarkDir: loaded.dir,
      });
      process.stderr.write(
        `[metabench] workspace materialized: ${materializedRepo.resolvedSource}` +
          `${materializedRepo.ref ? `@${materializedRepo.ref}` : ""} -> ` +
          `${materializedRepo.resolvedCommit.slice(0, 12)} (history=${materializedRepo.history})\n`,
      );
    }

    for (let i = 0; i < opts.repeat; i++) {
      if (opts.shouldStop?.()) {
        process.stderr.write(`[metabench] abort requested — skipping remaining repeat(s)\n`);
        break;
      }
      const repeatDir = join(resultDir, String(i));
      await mkdir(repeatDir, { recursive: true });
      try {
        const result = await runOnce({
          ctx,
          adapter,
          runId,
          repeatIndex: i,
          repeatDir,
          metabenchVersion: opts.metabenchVersion,
          harnessVersion,
          metabenchCommit,
          benchmarkFingerprint,
          manifestSha,
          materializedRepo,
          secrets,
          ...(opts.onHarnessComplete ? { onHarnessComplete: opts.onHarnessComplete } : {}),
        });
        await sanitizeDirectory(repeatDir, secrets, {
          preserveFiles: repeatCanonicalArtifacts(repeatDir),
        });
        if (!result) {
          deferredCount += 1;
          process.stderr.write(`[metabench] repeat ${i + 1}/${opts.repeat}: judge deferred\n`);
          continue;
        }
        runs.push(result);
        const denied = result.execution.network?.proxy_denied ?? 0;
        process.stderr.write(
          `[metabench] repeat ${i + 1}/${opts.repeat}: ` +
            `completion=${(result.correctness.completion * 100).toFixed(1)}% ` +
            `cost=${result.run_cost.cost_usd_available === false
              ? "unavailable"
              : `$${result.run_cost.cost_usd.toFixed(4)}`}` +
            // A missing allowlist host cripples the agent mid-run; never let it
            // masquerade as bad agent performance.
            (denied > 0 ? ` WARNING proxy_denied=${denied}` : "") +
            `\n`,
        );
      } catch (err) {
        if (err instanceof ArtifactCleanupError || err instanceof JudgeNondeterminismError) throw err;
        if (err instanceof LaunchCleanupError) {
          try {
            await rm(repeatDir, { recursive: true, force: true });
          } catch (cleanupError) {
            throw new ArtifactCleanupError(
              "unsafe harness-cleanup artifacts could not be removed",
              new AggregateError([err, cleanupError], "harness cleanup and repeat removal both failed"),
            );
          }
          throw new ArtifactCleanupError(
            "harness cleanup failed; the repeat artifacts were removed",
            err,
          );
        }
        // An infra error in one repeat must not discard the others: record a
        // degenerate result and keep going. Completed repeats stay aggregatable.
        const message = secrets.redact(err instanceof Error ? (err.stack ?? err.message) : String(err));
        await writeFile(
          join(repeatDir, "error.json"),
          JSON.stringify({ error: message }, null, 2) + "\n",
          "utf8",
        );
        await writePromptSnapshot(join(repeatDir, "prompt-snapshot.json"), loaded.promptArtifact).catch(
          () => undefined,
        );
        // Preserve a completed harness run and its real spend when grading or a
        // later host step fails. If the adapter never finished, create the same
        // deterministic zero-cost run record.
        const existingRun = await readRunArtifact(join(repeatDir, "run.json"));
        const proxyDenied =
          existingRun?.execution.network?.proxy_denied ?? await countProxyDenied(ctx);
        const run = existingRun
          ? {
              ...existingRun,
              run_cost: { ...existingRun.run_cost, exit_reason: "infra_error" },
              error: message.slice(0, 4000),
            }
          : infraErrorRunArtifact({
              ctx,
              adapterName: adapter.name,
              settings: requireAdapterSettings(adapter),
              pluginProvenance: secrets.redactValue(adapter.plugins),
              runId,
              repeatIndex: i,
              metabenchVersion: opts.metabenchVersion,
              harnessVersion,
              metabenchCommit,
              benchmarkFingerprint,
              manifestSha,
              materializedRepo,
              proxyDenied,
              error: message,
            });
        const judge: TestResultJson = {
          completion: 0,
          duration: 0,
          skipped_reason: "infrastructure error before valid judge output",
        };
        await writeRunArtifact(join(repeatDir, "run.json"), run);
        await writeJudgeArtifact(join(repeatDir, "judge.json"), judge);
        await sanitizeDirectory(repeatDir, secrets, {
          preserveFiles: repeatCanonicalArtifacts(repeatDir),
        });
        const result = joinRunAndJudge(secrets.redactValue(run), judge);
        runs.push(result);
        const denied = result.execution.network?.proxy_denied ?? 0;
        process.stderr.write(
          `[metabench] repeat ${i + 1}/${opts.repeat} failed (infra_error): ${message.split("\n")[0]}` +
            (denied > 0 ? ` WARNING proxy_denied=${denied}` : "") +
            `\n`,
        );
      }
    }
  } catch (error) {
    executionError = error;
  } finally {
    // Tear the egress gateway (proxy container + internal network) down whether
    // the loop completed, threw, or a repeat timed out.
    if (ctx.gateway) {
      try {
        await ctx.gateway.teardown();
      } catch (err) {
        const error = new Error(
          `egress gateway teardown failed: ${secrets.redact((err as Error).message)}`,
        );
        cleanupErrors.push(error);
        process.stderr.write(
          `[metabench] WARNING: ${error.message}\n`,
        );
      }
    }
    // Drop the shared repo checkout once every repeat has copied from it (kept
    // for debugging when the workspace is explicitly retained).
    if (repoCacheDir) {
      try {
        if (process.env.METABENCH_KEEP_WORKSPACE !== "1" || !materializedRepo) {
          await rm(repoCacheDir, { recursive: true, force: true });
        }
        forgetCleanupArtifact({ kind: "path", ref: repoCacheDir, action: "remove" });
      } catch (err) {
        cleanupErrors.push(new Error(`workspace source cleanup failed: ${secrets.redact((err as Error).message)}`));
      }
    }
    try {
      await adapter.dispose?.();
    } catch (err) {
      const error = new Error(
        `harness credential-home cleanup failed: ${secrets.redact((err as Error).message)}`,
      );
      cleanupErrors.push(error);
      process.stderr.write(
        `[metabench] WARNING: ${error.message}\n`,
      );
    }
    try {
      await sanitizeDirectory(resultDir, secrets, {
        preserveFiles: resultCanonicalArtifacts(resultDir, opts.repeat),
      });
    } catch (err) {
      cleanupErrors.push(new Error(`result sanitization failed: ${secrets.redact((err as Error).message)}`));
    }
  }

  const lifecycleErrors: unknown[] = [...cleanupErrors];
  if (executionError !== undefined) lifecycleErrors.unshift(executionError);
  if (lifecycleErrors.length === 1) throw lifecycleErrors[0];
  if (lifecycleErrors.length > 1) {
    throw new AggregateError(lifecycleErrors, "benchmark execution and cleanup did not complete safely");
  }

  if (runs.length === 0) {
    if (deferredCount > 0) return { runs, resultDir, judgeDeferred: true };
    throw new RunAbortedError();
  }
  const summary = secrets.redactValue(summarize(runs, ctx.pricing.rules));
  await writeJsonAtomic(join(resultDir, "summary.json"), summary);
  await sanitizeDirectory(resultDir, secrets, {
    preserveFiles: [
      ...resultCanonicalArtifacts(resultDir, opts.repeat),
      join(resultDir, "summary.json"),
    ],
  });
  if (runs.every((r) => r.run_cost.exit_reason === "infra_error")) {
    throw new Error(
      `all ${opts.repeat} repeat(s) failed with infra errors — see ${resultDir} (summary.json was still written)`,
    );
  }
  return { summary, runs, resultDir };
}

function repeatCanonicalArtifacts(repeatDir: string): string[] {
  return [
    join(repeatDir, "run.json"),
    join(repeatDir, "judge.json"),
  ];
}

function resultCanonicalArtifacts(resultDir: string, repeatCount: number): string[] {
  return Array.from({ length: repeatCount }, (_, index) =>
    repeatCanonicalArtifacts(join(resultDir, String(index))),
  ).flat();
}

interface RunOnceOptions {
  ctx: RunCtx;
  adapter: HarnessAdapter;
  runId: string;
  repeatIndex: number;
  repeatDir: string;
  metabenchVersion: string;
  harnessVersion: string;
  metabenchCommit: string | undefined;
  benchmarkFingerprint: string;
  manifestSha: string;
  materializedRepo: MaterializedRepo | undefined;
  secrets: SecretRegistry;
  onHarnessComplete?: (run: RunArtifact) => Promise<void>;
}

async function runOnce(opts: RunOnceOptions): Promise<RunResult | undefined> {
  const { ctx, adapter, repeatDir } = opts;
  const { loaded, instruction } = ctx;
  const { manifest, prompt } = loaded;

  const workspace = await provisionWorkspace(
    {
      ...(opts.materializedRepo ? { repoDir: opts.materializedRepo.dir } : {}),
      ...(instruction.workspace.type === "filesystem"
        ? { templateDir: join(loaded.dir, instruction.workspace.path) }
        : {}),
    },
    `${opts.runId}-${opts.repeatIndex}`,
  );

  let succeeded = false;
  let workspaceKept = false;
  try {
    const preSnapshot = await snapshotDirectory(workspace.workDir);
    await writePromptSnapshot(join(repeatDir, "prompt-snapshot.json"), loaded.promptArtifact);
    const harnessPrompt = composeHarnessPrompt(
      prompt,
      completionContractExample(instruction.output.files),
    );

    const settings = requireAdapterSettings(adapter);
    const adapterStart = process.hrtime.bigint();
    const adapterResult = opts.secrets.redactValue(await adapter.run({
      prompt: harnessPrompt,
      workspaceDir: workspace.workDir,
      // The benchmark dir holds the reference and judge scripts — only trusted
      // adapters (echo) may see it; a real harness must solve blind.
      ...(adapter.trusted ? { benchmarkDir: loaded.dir } : {}),
      manifest,
      instruction,
      ...(ctx.containerize
        ? {
            network: {
              mode: ctx.netPolicy.mode,
              containerize: true,
              allow: ctx.gateway?.allow ?? [],
              // Egress-gateway fields present only in restricted mode; a
              // sandbox-only container runs on the default network (no proxy).
              ...(ctx.gateway
                ? {
                    dockerNetwork: ctx.gateway.networkName,
                    proxyUrl: ctx.gateway.proxyUrl,
                    logPath: ctx.gateway.auditLogPath,
                  }
                : {}),
              ...(ctx.networkDns ? { dns: ctx.networkDns } : {}),
            },
          }
        : {}),
      env: {
        runId: `${opts.runId}-${opts.repeatIndex}`,
        logDir: repeatDir,
        agentTimeoutMs: ctx.agentTimeoutMs,
      },
      secrets: opts.secrets,
    }));
    // Authoritative cost wall clock, measured here — the harness-reported figure
    // is kept alongside for cross-checking but is not the scored number.
    const measuredWallClockSeconds = Number(process.hrtime.bigint() - adapterStart) / 1e9;
    warnOnUsageBreakdownMismatch(adapterResult);

    // Build the complete harness-run record now. It is written before grading
    // so real spend survives a judge infrastructure failure, then finalized
    // with the post-run claim and exit status below.
    const runCost = buildRunCost(adapterResult, measuredWallClockSeconds);

    const proxyDenied = await countProxyDenied(ctx);
    const harnessImageRef =
      typeof adapterResult.extra?.harness_image_ref === "string"
        ? adapterResult.extra.harness_image_ref
        : undefined;
    const harnessImageId =
      typeof adapterResult.extra?.harness_image_id === "string"
        ? adapterResult.extra.harness_image_id
        : undefined;
    const networkProv = networkBlock(ctx, {
      proxyDenied,
      ...(harnessImageRef ? { imageRef: harnessImageRef } : {}),
      ...(harnessImageId ? { imageId: harnessImageId } : {}),
    });
    const run: RunArtifact = {
      schema: "metabench/run/v1",
      run_id: opts.runId,
      repeat_index: opts.repeatIndex,
      timestamp: new Date().toISOString(),
      metabench: {
        version: opts.metabenchVersion,
        ...(opts.metabenchCommit ? { commit: opts.metabenchCommit } : {}),
      },
      host: hostInfo(),
      benchmark: {
        suite: manifest.suite,
        task: manifest.id,
        instruction: instruction.id,
        manifest_sha: opts.manifestSha,
        content_sha: contentSha(
          opts.benchmarkFingerprint,
          opts.materializedRepo,
          promptDigestForContentSha(loaded),
        ),
        prompt_source: loaded.promptArtifact.source,
      },
      harness: {
        name: adapter.name,
        ...cliType(adapter.name),
        settings,
        version: opts.harnessVersion,
        ...(adapterResult.modelId ? { model: adapterResult.modelId } : {}),
        ...(adapterResult.extra?.model_unrecognized === true ? { model_unrecognized: true } : {}),
        ...(adapterResult.plugins ? { plugins: adapterResult.plugins } : {}),
      },
      execution: buildExecution(ctx, true, undefined, opts.materializedRepo, networkProv),
      run_cost: runCost,
      agent_claim: {
        contract_present: false,
        contract_valid: false,
        success: false,
        errors: [],
        outputs: [],
        files_unverified: [],
      },
      missing_required_files: [],
      artifacts: {
        judge: "judge.json",
        ...(adapterResult.rawTranscriptPath
          ? safeArtifactPath(repeatDir, adapterResult.rawTranscriptPath, "transcript")
          : {}),
        ...(adapterResult.sessionsPath
          ? safeArtifactPath(repeatDir, adapterResult.sessionsPath, "sessions")
          : {}),
        ...(adapterResult.completion ? { completion: "completion.json" } : {}),
        prompt_snapshot: "prompt-snapshot.json",
      },
    };
    await writeRunArtifact(join(repeatDir, "run.json"), opts.secrets.redactValue(run));

    // Tamper check: trusted adapters can receive benchmarkDir, and adapters still
    // run inside this process. If benchmark files changed during the run, the
    // judge scripts and answers can no longer be trusted — skip grading.
    const postFingerprint = await fingerprintBenchmarkContext(loaded);
    const fingerprintOk = postFingerprint === opts.benchmarkFingerprint;

    const diff = await diffWorkspace(workspace.workDir, preSnapshot);
    await writeFile(join(repeatDir, "workspace-diff.json"), JSON.stringify(diff, null, 2), "utf8");

    // Persist declared outputs into <repeat>/output before grading so they
    // survive workspace deletion (success/agent_error) and a later infra error
    // (which reuses run.json from disk). Agent-authored: never read as results,
    // and redacted as written so a hard kill mid-grading leaves no raw secret.
    const missingOnDisk: string[] = [];
    const outputDir = join(repeatDir, "output");
    for (const rel of instruction.output.files) {
      const src = await resolveContainedRegularFile(workspace.workDir, rel);
      if (!src) {
        missingOnDisk.push(rel);
        continue;
      }
      await mkdir(outputDir, { recursive: true });
      await writeFile(
        await prepareContainedDestinationFile(outputDir, rel),
        opts.secrets.redactBuffer(await readFile(src)),
      );
      run.artifacts.outputs = "output";
    }

    const agentClaim = await evaluateAgentClaim(
      adapterResult,
      instruction,
      diff,
      workspace.workDir,
      repeatDir,
    );

    run.execution = buildExecution(ctx, true, fingerprintOk, opts.materializedRepo, networkProv);
    run.agent_claim = agentClaim;
    run.missing_required_files = missingOnDisk;
    await writeRunArtifact(join(repeatDir, "run.json"), opts.secrets.redactValue(run));

    if (opts.onHarnessComplete) {
      try {
        await opts.onHarnessComplete(opts.secrets.redactValue(run));
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        process.stderr.write(`[metabench] weekly snapshot after harness failed: ${message}\n`);
      }
    }

    if (ctx.skipJudge) {
      // The full tree is only on disk when Room B would have graded it. Declared
      // output.files are already in <repeat>/output and are enough otherwise.
      if (instruction.output.includeWorkspace) {
        await preserveFailedWorkspace(workspace, repeatDir, opts.secrets, "deferred");
        workspaceKept = true;
      }
      succeeded = true;
      return undefined;
    }

    const judgePath = join(repeatDir, "judge.json");

    // Only a "no outputs at all" guard when specific files are required; with
    // includeWorkspace the whole workspace is graded so an empty files list is fine.
    const allMissing = instruction.output.files.length > 0 && missingOnDisk.length === instruction.output.files.length;
    const changedFiles = new Set([...diff.added, ...diff.modified]);
    const hasChangedGradableOutput = instruction.output.includeWorkspace
      ? changedFiles.size > 0
      : instruction.output.files.some((file) => changedFiles.has(file));
    const needsArtifactSalvage = !agentClaim.contract_valid || !agentClaim.success;
    const skipReason = !fingerprintOk
      ? "benchmark directory modified during the agent run (tamper check failed)"
      : allMissing
        ? "no output.files exist after run"
        : needsArtifactSalvage && !hasChangedGradableOutput
          ? "no gradable output was added or modified by the agent"
          : undefined;

    let judge: TestResultJson;
    if (skipReason) {
      judge = await writeSkippedJudge(judgePath, skipReason, opts.secrets);
    } else {
      judge = await runJudge(ctx, {
        agentWorkspaceDir: workspace.workDir,
        judgeOutPath: judgePath,
        materializedRepo: opts.materializedRepo,
        gradeId: `${opts.runId}-${opts.repeatIndex}-grade`,
        secrets: opts.secrets,
        captureWorkspaceTo: join(repeatDir, "judge"),
      });
    }
    judge = opts.secrets.redactValue(judge);
    finalizeExitReason(run, judge);
    if (await directoryHasEntries(join(repeatDir, "judge"))) {
      run.artifacts.judge_workspace = "judge";
    }

    const safeRun = opts.secrets.redactValue(run);
    await writeRunArtifact(join(repeatDir, "run.json"), safeRun);
    await writeJudgeArtifact(judgePath, judge);
    const result = opts.secrets.redactValue(joinRunAndJudge(safeRun, judge));
    succeeded = true;
    return result;
  } finally {
    // A deferred includeWorkspace repeat already moved this tree into the repeat dir.
    if (!workspaceKept) {
      if (process.env.METABENCH_KEEP_WORKSPACE === "1") {
        // Explicit keep leaves the workspace in the tmpdir for debugging, but it
        // is still a persisted artifact and must not retain known credentials.
        await sanitizeWorkspaceOrRemove(workspace, opts.secrets);
      } else if (succeeded) {
        // Sanitize before deletion so a failed rm cannot strand raw credentials.
        await sanitizeAndRemoveWorkspace(workspace, opts.secrets);
      } else {
        // A failing repeat's workspace is the primary debugging artifact — move it
        // into the repeat dir instead of deleting it.
        await preserveFailedWorkspace(workspace, repeatDir, opts.secrets, "failing");
      }
    }
  }
}

// benchmark.content_sha must change whenever the benchmark files, resolved prompt,
// or agent starting workspace changes. For a static filesystem workspace the
// fingerprint of the benchmark dir covers the files, but a git workspace base
// lives in an external checkout outside that dir and prompt_source can be fetched
// from outside the dir, so fold both durable identifiers in.
export function contentSha(
  benchmarkFingerprint: string,
  repo: MaterializedRepo | undefined,
  externalPromptDigest?: string,
): string {
  if (!repo && !externalPromptDigest) return benchmarkFingerprint;
  if (!externalPromptDigest && repo) {
    return createHash("sha256")
      .update(`${benchmarkFingerprint}|${repo.resolvedCommit}`)
      .digest("hex")
      .slice(0, 16);
  }
  return createHash("sha256")
    .update(`${benchmarkFingerprint}|${repo?.resolvedCommit ?? ""}|${externalPromptDigest ?? ""}`)
    .digest("hex")
    .slice(0, 16);
}

export function promptDigestForContentSha(
  loaded: Pick<LoadedManifest, "promptArtifact">,
): string | undefined {
  const source = loaded.promptArtifact.source;
  if (source.type === "github_issue" && !source.snapshot_file) {
    return loaded.promptArtifact.digest;
  }
  return undefined;
}

// The honest agent-phase network provenance. Trusted adapters are recorded as
// host-side and unenforced; real adapters record either their open container or
// the restricted gateway when it actually ran.
function networkBlock(
  ctx: RunCtx,
  o: { proxyDenied: number; imageRef?: string; imageId?: string },
): RunResult["execution"]["network"] {
  if (!ctx.containerize) {
    return {
      mode: ctx.netPolicy.mode,
      enforcement: "host",
      enforced: false,
      allow: [],
      proxy_denied: 0,
      ...(o.imageRef ? { image_ref: o.imageRef } : {}),
      ...(o.imageId ? { image_id: o.imageId } : {}),
    };
  }
  if (ctx.netPolicy.mode === "open") {
    return {
      mode: "open",
      enforcement: "container",
      enforced: true,
      allow: [],
      proxy_denied: 0,
      ...(o.imageRef ? { image_ref: o.imageRef } : {}),
      ...(o.imageId ? { image_id: o.imageId } : {}),
    };
  }
  return {
    mode: ctx.netPolicy.mode,
    enforcement: "container-egress-gateway",
    enforced: !!ctx.gateway,
    allow: ctx.gateway?.allow ?? ctx.netPolicy.allow,
    proxy_denied: o.proxyDenied,
    ...(o.imageRef ? { image_ref: o.imageRef } : {}),
    ...(o.imageId ? { image_id: o.imageId } : {}),
  };
}

async function countProxyDenied(ctx: RunCtx): Promise<number> {
  return ctx.gateway
    ? countDenied(await readFile(ctx.gateway.auditLogPath, "utf8").catch(() => ""))
    : 0;
}

function buildExecution(
  ctx: RunCtx,
  isolated: boolean,
  fingerprintOk?: boolean, // omitted when the tamper check never ran (infra-error repeats)
  repo?: MaterializedRepo,
  network?: RunResult["execution"]["network"],
): RunResult["execution"] {
  return {
    // The benchmark-stage sandbox guarantee is Docker-only.
    isolated,
    // The agent CLI ran in a container with only its copied /workspace available —
    // it could not read the benchmark reference/fixtures. Orthogonal to the network policy.
    harness_sandboxed: ctx.containerize,
    ...(network ? { network } : {}),
    ...(fingerprintOk === undefined ? {} : { benchmark_fingerprint_ok: fingerprintOk }),
    ...(ctx.image ? { image_ref: ctx.image.ref, image_id: ctx.image.id } : {}),
    ...(repo
      ? {
          workspace_repo: {
            source: repo.source,
            ...(repo.ref ? { ref: repo.ref } : {}),
            resolved_commit: repo.resolvedCommit,
            history: repo.history,
            remote: repo.remote,
          },
        }
      : {}),
  };
}

// Surface usage-capture inconsistencies at run time: a per-model breakdown
// whose token sum diverges from the flat totals means the harness CLI's usage
// schema drifted or attribution is partial. Aggregation already falls back to
// the flat totals when the breakdown accounts for LESS than the flat sum (see
// computedRepeatCost in aggregate.ts); this warns in both directions.
function warnOnUsageBreakdownMismatch(r: AdapterRunResult): void {
  if (!r.models?.length) return;
  const flatTotal = r.tokensIn + r.tokensOut + r.cacheReadTokens + r.cacheCreationTokens;
  if (flatTotal === 0) return;
  const modelsTotal = r.models.reduce(
    (sum, m) => sum + m.tokensIn + m.tokensOut + m.cacheReadTokens + m.cacheCreationTokens,
    0,
  );
  const delta = Math.abs(modelsTotal - flatTotal) / flatTotal;
  if (delta <= 0.05) return;
  const detail =
    modelsTotal < flatTotal
      ? "partial attribution; comparable cost falls back to flat totals"
      : "breakdown exceeds flat totals";
  process.stderr.write(
    `[metabench] WARNING: per-model usage sum (${modelsTotal} tokens) vs flat totals (${flatTotal}) differ by ${(delta * 100).toFixed(0)}% (${detail})\n`,
  );
}

// The harness-run cost record. exit_reason starts as the adapter's own;
// runOnce promotes it to agent_error once grading decisions are known.
function buildRunCost(
  r: AdapterRunResult,
  measuredWallClockSeconds: number,
): RunResult["run_cost"] {
  const cost: RunResult["run_cost"] = {
    wall_clock_seconds: measuredWallClockSeconds,
    adapter_reported_wall_clock_seconds: r.wallClockSeconds,
    tokens_in: r.tokensIn,
    tokens_out: r.tokensOut,
    cache_read_tokens: r.cacheReadTokens,
    cache_creation_tokens: r.cacheCreationTokens,
    cost_usd: r.costUsd,
    ...(r.costUsdAvailable === false ? { cost_usd_available: false } : {}),
    ...(r.usageComplete === false ? { usage_complete: false } : {}),
    ...(r.models?.length
      ? {
          models: r.models.map((m) => ({
            model: m.modelId,
            tokens_in: m.tokensIn,
            tokens_out: m.tokensOut,
            cache_read_tokens: m.cacheReadTokens,
            cache_creation_tokens: m.cacheCreationTokens,
            ...(m.costUsd === undefined ? {} : { cost_usd: m.costUsd }),
          })),
        }
      : {}),
    exit_reason: r.exitReason,
  };
  // Cross-harness comparable cost is NOT persisted here — it is derived at read
  // time from these raw tokens × the active price table (see aggregate.ts).
  return cost;
}

function infraErrorRunArtifact(params: {
  ctx: RunCtx;
  adapterName: string;
  pluginProvenance: HarnessPluginProvenance | undefined;
  settings: HarnessExecutionSettings;
  runId: string;
  repeatIndex: number;
  metabenchVersion: string;
  harnessVersion: string;
  metabenchCommit: string | undefined;
  benchmarkFingerprint: string;
  manifestSha: string;
  materializedRepo: MaterializedRepo | undefined;
  proxyDenied: number;
  error: string;
}): RunArtifact {
  const { ctx } = params;
  return {
    schema: "metabench/run/v1",
    run_id: params.runId,
    repeat_index: params.repeatIndex,
    timestamp: new Date().toISOString(),
    metabench: {
      version: params.metabenchVersion,
      ...(params.metabenchCommit ? { commit: params.metabenchCommit } : {}),
    },
    host: hostInfo(),
    benchmark: {
      suite: ctx.loaded.manifest.suite,
      task: ctx.loaded.manifest.id,
      instruction: ctx.instruction.id,
      manifest_sha: params.manifestSha,
      content_sha: contentSha(
        params.benchmarkFingerprint,
        params.materializedRepo,
        promptDigestForContentSha(ctx.loaded),
      ),
      prompt_source: ctx.loaded.promptArtifact.source,
    },
    harness: {
      name: params.adapterName,
      ...cliType(params.adapterName),
      settings: params.settings,
      version: params.harnessVersion,
      ...(params.pluginProvenance ? { plugins: params.pluginProvenance } : {}),
    },
    execution: buildExecution(
      ctx,
      true,
      undefined,
      params.materializedRepo,
      networkBlock(ctx, { proxyDenied: params.proxyDenied }),
    ),
    run_cost: {
      wall_clock_seconds: 0,
      adapter_reported_wall_clock_seconds: 0,
      tokens_in: 0,
      tokens_out: 0,
      cache_read_tokens: 0,
      cache_creation_tokens: 0,
      cost_usd: 0,
      cost_usd_available: false,
      usage_complete: false,
      exit_reason: "infra_error",
    },
    agent_claim: {
      contract_present: false,
      contract_valid: false,
      success: false,
      errors: [],
      outputs: [],
      files_unverified: [],
    },
    missing_required_files: [],
    artifacts: {
      judge: "judge.json",
      prompt_snapshot: "prompt-snapshot.json",
    },
    error: params.error.slice(0, 4000),
  };
}

async function evaluateAgentClaim(
  adapterResult: AdapterRunResult,
  instruction: Instruction,
  diff: WorkspaceDiff,
  workspaceDir: string,
  repeatDir: string,
): Promise<AgentClaim> {
  const errors = [...(adapterResult.completionErrors ?? [])];
  if (!adapterResult.completion) {
    return {
      contract_present: false,
      contract_valid: false,
      success: false,
      errors: errors.length > 0 ? errors : ["agent did not emit a completion contract"],
      outputs: [],
      files_unverified: [],
    };
  }

  const contract = adapterResult.completion;
  if (contract.runCommand) {
    errors.push("runCommand is no longer supported; benchmarks use a single judge.command");
  }

  const writtenSet = new Set([...diff.added, ...diff.modified]);
  const unverified = new Set<string>();
  if (contract.success) {
    const expected = new Set(instruction.output.files);
    const declared = new Set(contract.outputs);
    for (const output of instruction.output.files) {
      if (!declared.has(output)) {
        errors.push(`expected output was not declared in completion outputs: ${output}`);
      }
    }
    const gradesFullWorkspace = instruction.output.includeWorkspace;
    for (const output of contract.outputs) {
      // Without includeWorkspace only files listed in output.files are copied to
      // Room B, so declaring anything else is a contract error. With includeWorkspace
      // the whole workspace is copied, so extra declared outputs are allowed.
      if (!expected.has(output) && !gradesFullWorkspace) {
        errors.push(`declared output is not listed in instruction.output.files: ${output}`);
      }
      const onDisk = !!(await resolveContainedRegularFile(workspaceDir, output));
      if (!onDisk) {
        errors.push(`declared output does not exist: ${output}`);
        unverified.add(output);
        continue;
      }
      if (!writtenSet.has(output)) {
        errors.push(`declared output was not added or modified by the agent: ${output}`);
        unverified.add(output);
      }
    }

    for (const output of instruction.output.files) {
      const onDisk = !!(await resolveContainedRegularFile(workspaceDir, output));
      if (!onDisk) {
        unverified.add(output);
      }
    }
  }

  const filesUnverified = [...unverified];
  const contractValid = filesUnverified.length === 0 && errors.length === 0;

  await writeFile(
    join(repeatDir, "completion.json"),
    JSON.stringify(contract, null, 2) + "\n",
    "utf8",
  );

  return {
    contract_present: true,
    contract_valid: contractValid,
    success: contract.success,
    ...(contract.error ? { error: contract.error } : {}),
    errors,
    outputs: contract.outputs,
    ...(contract.runCommand ? { runCommand: contract.runCommand } : {}),
    files_unverified: filesUnverified,
  };
}

interface StageExecOptions {
  label: string;
  image: DockerImageIdentity;             // the benchmark image (Room B)
  hostWorkspaceDir: string;               // assembled grading workspace
  command: string;                        // manifest command template
  outPath: string;
  timeoutMs: number;
  isolation?: StageIsolation;
  inputsFile?: string;                    // host path; exposed as METABENCH_INPUTS
  captureWorkspaceTo?: string;            // host dir for the container /workspace
}

// Single execution seam shared by every stage. All benchmark stages run in
// Docker; the pure planStage() keeps mount and network isolation unit-testable.
async function execStage(ctx: RunCtx, opts: StageExecOptions): Promise<ExecResult> {
  const isolation = opts.isolation ?? {};

  const plan = planStage({
    benchmarkDir: ctx.loaded.dir,
    hostWorkspaceDir: opts.hostWorkspaceDir,
    commandTemplate: opts.command,
    outPath: opts.outPath,
    isolation,
    ...(opts.inputsFile ? { inputsFile: opts.inputsFile } : {}),
    extraMounts: ctx.dockerCfg.mounts ?? [],
    extraRunArgs: ctx.dockerCfg.run_args ?? [],
  });
  const res = await runInContainer(
    {
      benchmarkDir: ctx.loaded.dir,
      command: plan.command,
      mounts: plan.mounts,
      env: plan.env,
      workdir: plan.workdir,
      runArgs: plan.runArgs,
      timeoutMs: opts.timeoutMs,
      ...(opts.captureWorkspaceTo ? { captureWorkspaceTo: opts.captureWorkspaceTo } : {}),
    },
    opts.image,
  );

  assertStageExit(opts.label, res);
  return res;
}

interface GradeOptions {
  agentWorkspaceDir: string;                    // Room A output (agent's full workspace)
  judgeOutPath: string;
  materializedRepo: MaterializedRepo | undefined;
  gradeId: string;
  secrets: SecretRegistry;
  captureWorkspaceTo?: string;
}

// Grade in Room B — the benchmark image with NO CLI. Assemble a fresh grading
// workspace from the same scaffolding the agent started with and overlay ONLY the
// agent's declared output.files (or the whole workspace when output.includeWorkspace
// is set), so the agent can influence grading solely through those files (never the
// harness/build scaffolding) unless it opts into the whole tree. Then run the
// benchmark's single judge command over the committed fixtures — it builds/runs the
// agent's (untrusted) output AND grades it, sandboxed (no network) by default. Room A
// never mounted the judge folder; public fixture secrecy is separately governed by
// the agent network policy. A non-zero exit scores completion 0.
async function runJudge(ctx: RunCtx, opts: GradeOptions): Promise<TestResultJson> {
  const { loaded, instruction } = ctx;
  const { agentWorkspaceDir, judgeOutPath } = opts;

  const grade = await provisionWorkspace(
    {
      ...(opts.materializedRepo ? { repoDir: opts.materializedRepo.dir } : {}),
      ...(instruction.workspace.type === "filesystem"
        ? { templateDir: join(loaded.dir, instruction.workspace.path) }
        : {}),
    },
    opts.gradeId,
  );
  // Only this empty directory is mounted read-write at /out. The untrusted
  // program executed by judge.command cannot see or overwrite sibling run
  // artifacts in repeatDir.
  const judgeOutputDir = await mkdtemp(join(tmpdir(), "metabench-judge-out-"));
  const containerJudgePath = join(judgeOutputDir, "judge.json");
  // Holds the answers-stripped fixtures mounted as $METABENCH_INPUTS. Separate
  // from judgeOutputDir so it is mounted read-only at /inputs, never under /out.
  const judgeInputsDir = await mkdtemp(join(tmpdir(), "metabench-judge-inputs-"));
  try {
    if (instruction.output.includeWorkspace) {
      // Grade the agent's FULL post-run workspace (for multi-file solutions): copy
      // everything the agent left onto the scaffolding, not just output.files. The
      // agent then controls the whole build tree, which weakens the anti-cheat
      // boundary — hence opt-in per benchmark. The committed judge folder + fixtures
      // are still mounted from /benchmark (not the agent's workspace), so their
      // provenance remains benchmark-owned rather than agent-authored.
      await copyAgentWorkspace(agentWorkspaceDir, grade.workDir);
    } else {
      // Overlay ONLY the agent's declared output files onto the clean scaffolding,
      // so the agent influences grading solely through them.
      for (const rel of instruction.output.files) {
        const src = await resolveContainedRegularFile(agentWorkspaceDir, rel);
        if (!src) continue; // agent did not produce a safe regular file; leave the scaffolding stub
        const dst = await prepareContainedDestinationFile(grade.workDir, rel);
        await copyFile(src, dst);
      }
    }

    // One grading step: build/run the agent's output AND grade it, over the committed
    // fixtures. The assembled Room B workspace is copied into a throwaway image,
    // so the judge reads /workspace from its container filesystem, not a host mount.
    // The stage provides $METABENCH_WORKSPACE (/workspace), $METABENCH_OUT
    // (judge.json), and $METABENCH_INPUTS (fixtures). sandbox (default true) adds
    // --network=none.
    // $METABENCH_INPUTS is exposed to a container that EXECUTES agent-authored
    // code, so the framework mounts an answers-stripped copy rather than the
    // committed fixtures. The full fixtures stay readable at /benchmark for the
    // trusted grader. Masking here means a benchmark author cannot forget it.
    const fixturesPath = await resolveFixturesPath(loaded);
    const maskedInputsPath = fixturesPath
      ? await writeInputsOnlyFixtures(fixturesPath, judgeInputsDir)
      : undefined;
    // Mount the suite _shared/ only when it exists: a bind mount of a missing
    // host dir would otherwise fail (or, with -v, create a root-owned empty
    // dir inside the user's checkout).
    const mountShared = await stat(join(dirname(loaded.dir), "_shared")).then((s) => s.isDirectory(), () => false);

    // One grading pass over the assembled Room B workspace. Factored out so the
    // determinism check below can run it twice against the SAME agent output.
    // `undefined` means the stage violated the contract (non-zero exit/timeout),
    // which scores completion 0.
    const gradeOnce = async (outPath: string): Promise<TestResultJson | undefined> => {
      const judgeImage = await createWorkspaceImage(
        ctx.image,
        grade.workDir,
        ephemeralImageTag("judge-workspace"),
      );
      let res: ExecResult;
      try {
        res = await execStage(ctx, {
          label: "judge",
          image: judgeImage,
          hostWorkspaceDir: grade.workDir,
          command: instruction.judge.command,
          outPath,
          timeoutMs: stageTimeoutMs(instruction, "judge"),
          isolation: {
            mountWorkspace: false,
            workspaceInImage: true,
            mountShared,
            networkNone: instruction.judge.sandbox,
          },
          ...(maskedInputsPath ? { inputsFile: maskedInputsPath } : {}),
          ...(opts.captureWorkspaceTo ? { captureWorkspaceTo: opts.captureWorkspaceTo } : {}),
        });
      } catch (err) {
        if (!(err instanceof StageError)) throw err;
        stageFailure = err;
        return undefined;
      } finally {
        // cleanup=none keeps the per-repeat judge image (its kept containers
        // reference it); container/full remove this scratch image immediately.
        if (!keepContainers()) await removeImage(judgeImage.ref);
      }
      return opts.secrets.redactValue(
        await parseOutput(outPath, res, TestResultSchema, "judge"),
      );
    };

    let stageFailure: StageError | undefined;
    const first = await gradeOnce(containerJudgePath);

    // Opt-in determinism check: grade the same agent output a second time and
    // require an identical verdict. A judge must be a pure function of the
    // agent's output plus the committed fixtures — if it is not, its noise is
    // reported as the AGENT's variance across repeats, which is the hardest
    // kind of wrong number to notice from the outside. Off by default because
    // it doubles grading cost.
    if (verifyJudgeDeterminism()) {
      const secondPath = join(judgeOutputDir, "judge-verify.json");
      const secondFailure = stageFailure;
      stageFailure = undefined;
      const second = await gradeOnce(secondPath);
      const describe = (r: TestResultJson | undefined): string =>
        r === undefined ? "contract violation (scored 0)" : JSON.stringify({ completion: r.completion, score: r.score });
      const same =
        (first === undefined) === (second === undefined) &&
        first?.completion === second?.completion &&
        first?.score === second?.score;
      if (!same) {
        throw new JudgeNondeterminismError(
          `judge is not deterministic: grading the same agent output twice produced ` +
            `${describe(first)} then ${describe(second)}. A judge must depend only on the ` +
            `agent's output and the committed fixtures — not on wall clock, host speed, ` +
            `network, locale, filesystem order, or randomness.`,
        );
      }
      stageFailure = secondFailure;
    }

    if (first === undefined) {
      // Non-zero exit: the agent's output failed to build/run/grade. Score 0.
      return writeSkippedJudge(
        judgeOutPath,
        `grading failed: ${stageFailure?.message ?? "judge stage violated the shell contract"}`,
        opts.secrets,
      );
    }
    const judge = first;
    await writeJudgeArtifact(judgeOutPath, judge);
    return judge;
  } finally {
    const cleanupErrors: unknown[] = [];
    try {
      await sanitizeAndRemoveWorkspace(grade, opts.secrets);
    } catch (error) {
      cleanupErrors.push(error);
    }
    try {
      await sanitizeAndRemovePath(
        judgeOutputDir,
        () => rm(judgeOutputDir, { recursive: true, force: true }),
        opts.secrets,
      );
    } catch (error) {
      cleanupErrors.push(error);
    }
    try {
      await sanitizeAndRemovePath(
        judgeInputsDir,
        () => rm(judgeInputsDir, { recursive: true, force: true }),
        opts.secrets,
      );
    } catch (error) {
      cleanupErrors.push(error);
    }
    if (cleanupErrors.length === 1) throw cleanupErrors[0];
    if (cleanupErrors.length > 1) {
      throw new AggregateError(cleanupErrors, "judge temporary-artifact cleanup failed");
    }
  }
}

async function resolveFixturesPath(loaded: LoadedManifest): Promise<string | undefined> {
  const local = join(loaded.dir, "judge", "fixtures.json");
  try {
    if ((await stat(local)).isFile()) return local;
  } catch {
    // no benchmark-local fixtures
  }
  const shared = join(dirname(loaded.dir), "_shared", "parity-fixtures.json");
  try {
    if ((await stat(shared)).isFile()) return shared;
  } catch {
    // no suite-shared fixtures
  }
  return undefined;
}

async function writeSkippedJudge(
  outPath: string,
  reason: string,
  secrets?: SecretRegistry,
): Promise<TestResultJson> {
  const judge = secrets?.redactValue<TestResultJson>({
    completion: 0,
    duration: 0,
    skipped_reason: reason,
  }) ?? {
    completion: 0,
    duration: 0,
    skipped_reason: reason,
  };
  await writeJudgeArtifact(outPath, judge);
  return judge;
}

function finalizeExitReason(run: RunArtifact, judge: TestResultJson): void {
  if (
    run.run_cost.exit_reason === "success" &&
    (!run.agent_claim.contract_valid || !run.agent_claim.success || judge.skipped_reason)
  ) {
    run.run_cost.exit_reason = "agent_error";
  }
}

async function directoryHasEntries(dir: string): Promise<boolean> {
  try {
    return (await readdir(dir)).length > 0;
  } catch {
    return false;
  }
}

// Grade repeats that have run.json and no judge.json. An empty tree returns
// before Docker is touched, so a cloud fetch that saved nothing can call this
// on a machine whose daemon is not the one under test.
export async function gradeDeferredResults(
  resultsRoot: string,
  benchmarkRoots?: string[],
): Promise<RunResult[]> {
  const repeatDirs = await findDeferredRepeatDirs(resultsRoot);
  if (repeatDirs.length === 0) return [];
  const groups = new Map<string, string[]>();
  for (const repeatDir of repeatDirs) {
    const run = await readRunArtifact(join(repeatDir, "run.json"));
    if (!run) continue;
    const key = `${run.benchmark.suite}/${run.benchmark.task}\0${run.benchmark.instruction}`;
    const list = groups.get(key) ?? [];
    list.push(repeatDir);
    groups.set(key, list);
  }
  if (groups.size === 0) return [];

  const roots = benchmarkRoots ?? await findBenchmarkRoots(process.cwd());
  const secrets = new SecretRegistry();
  const graded: RunResult[] = [];
  for (const [key, dirs] of groups) {
    const slug = key.split("\0")[0]!;
    const loaded = await resolveBenchmark(roots, slug);
    graded.push(...await gradeLoadedRepeats(loaded, dirs, secrets));
  }
  return graded;
}

async function gradeLoadedRepeats(
  loaded: LoadedManifest,
  repeatDirs: string[],
  secrets: SecretRegistry,
): Promise<RunResult[]> {
  const first = await readRunArtifact(join(repeatDirs[0]!, "run.json"));
  if (!first) return [];
  const instruction = findInstruction(loaded.manifest, first.benchmark.instruction);
  const { dockerCfg, image } = await openBenchmarkImage(loaded, instruction);
  const ctx: RunCtx = {
    loaded,
    instruction,
    agentTimeoutMs: agentTimeoutMs(instruction),
    dockerCfg,
    image,
    netPolicy: resolveNetworkPolicy(loaded.manifest, instruction),
    containerize: false,
    gateway: undefined,
    networkDns: undefined,
    pricing: loadPricingTable(process.env),
    skipJudge: false,
  };
  let materializedRepo: MaterializedRepo | undefined;
  let repoCacheDir: string | undefined;
  const results: RunResult[] = [];
  try {
    if (instruction.workspace.type === "git") {
      const gradeId = generateRunId();
      repoCacheDir = join(tmpdir(), `metabench-${gradeId}-repo-src`);
      journalCleanupArtifact({ kind: "path", ref: repoCacheDir, action: "remove" });
      if (instruction.workspace.history === "keep") {
        process.stderr.write(
          "[metabench] WARNING: workspace.history=keep — full git history is exposed to the " +
            "agent, which can mine prior commits for the answer; this defeats the anti-cheat " +
            'guarantee. Results are flagged execution.workspace_repo.history="keep".\n',
        );
      }
      materializedRepo = await materializeRepo({
        source: instruction.workspace.source,
        ...(instruction.workspace.ref ? { ref: instruction.workspace.ref } : {}),
        history: instruction.workspace.history,
        destDir: repoCacheDir,
        benchmarkDir: loaded.dir,
      });
    }
    for (const repeatDir of repeatDirs) {
      results.push(await gradeOneDeferred(ctx, repeatDir, materializedRepo, secrets));
    }
  } finally {
    if (repoCacheDir) {
      try {
        if (process.env.METABENCH_KEEP_WORKSPACE !== "1" || !materializedRepo) {
          await rm(repoCacheDir, { recursive: true, force: true });
        }
        forgetCleanupArtifact({ kind: "path", ref: repoCacheDir, action: "remove" });
      } catch (err) {
        process.stderr.write(
          `[metabench] WARNING: workspace source cleanup failed: ${secrets.redact((err as Error).message)}\n`,
        );
      }
    }
  }
  return results;
}

async function gradeOneDeferred(
  ctx: RunCtx,
  repeatDir: string,
  materializedRepo: MaterializedRepo | undefined,
  secrets: SecretRegistry,
): Promise<RunResult> {
  const run = await readRunArtifact(join(repeatDir, "run.json"));
  if (!run) throw new Error(`deferred repeat is missing a readable run.json: ${repeatDir}`);
  const { instruction } = ctx;
  const skipReason = deferredSkipReason(instruction, run, await readWorkspaceDiff(repeatDir));
  const judgePath = join(repeatDir, "judge.json");
  let judge: TestResultJson;
  if (skipReason) {
    judge = await writeSkippedJudge(judgePath, skipReason, secrets);
  } else {
    const agentWorkspaceDir = instruction.output.includeWorkspace
      ? join(repeatDir, "workspace", "work")
      : join(repeatDir, "output");
    if (instruction.output.includeWorkspace) {
      const info = await stat(agentWorkspaceDir).catch(() => undefined);
      if (!info?.isDirectory()) {
        throw new Error(`deferred grading needs the agent workspace at ${agentWorkspaceDir}`);
      }
    }
    judge = await runJudge(ctx, {
      agentWorkspaceDir,
      judgeOutPath: judgePath,
      materializedRepo,
      gradeId: `${run.run_id}-${run.repeat_index}-grade`,
      secrets,
      captureWorkspaceTo: join(repeatDir, "judge"),
    });
  }
  if (await directoryHasEntries(join(repeatDir, "judge"))) {
    run.artifacts.judge_workspace = "judge";
  }
  finalizeExitReason(run, judge);
  const safeRun = secrets.redactValue(run);
  await writeRunArtifact(join(repeatDir, "run.json"), safeRun);
  await writeJudgeArtifact(judgePath, judge);
  await sanitizeDirectory(repeatDir, secrets, {
    preserveFiles: repeatCanonicalArtifacts(repeatDir),
  });
  return secrets.redactValue(joinRunAndJudge(safeRun, judge));
}

function deferredSkipReason(
  instruction: Instruction,
  run: RunArtifact,
  diff: WorkspaceDiff | undefined,
): string | undefined {
  if (run.execution.benchmark_fingerprint_ok === false) {
    return "benchmark directory modified during the agent run (tamper check failed)";
  }
  const missing = run.missing_required_files;
  const allMissing = instruction.output.files.length > 0 && missing.length === instruction.output.files.length;
  if (allMissing) return "no output.files exist after run";
  const changed = new Set([...(diff?.added ?? []), ...(diff?.modified ?? [])]);
  const hasChangedGradableOutput = instruction.output.includeWorkspace
    ? changed.size > 0
    : instruction.output.files.some((file) => changed.has(file));
  const needsArtifactSalvage = !run.agent_claim.contract_valid || !run.agent_claim.success;
  if (needsArtifactSalvage && !hasChangedGradableOutput) {
    return "no gradable output was added or modified by the agent";
  }
  return undefined;
}

async function readWorkspaceDiff(repeatDir: string): Promise<WorkspaceDiff | undefined> {
  try {
    const parsed = JSON.parse(await readFile(join(repeatDir, "workspace-diff.json"), "utf8")) as Partial<WorkspaceDiff>;
    if (!Array.isArray(parsed.added) || !Array.isArray(parsed.modified)) return undefined;
    return {
      added: parsed.added.filter((file): file is string => typeof file === "string"),
      modified: parsed.modified.filter((file): file is string => typeof file === "string"),
      removed: Array.isArray(parsed.removed)
        ? parsed.removed.filter((file): file is string => typeof file === "string")
        : [],
    };
  } catch {
    return undefined;
  }
}

async function findDeferredRepeatDirs(root: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    let entries: import("node:fs").Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const hasRun = entries.some((entry) => entry.isFile() && entry.name === "run.json");
    const hasJudge = entries.some((entry) => entry.isFile() && entry.name === "judge.json");
    if (hasRun && !hasJudge) out.push(dir);
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (isPreservedWorkspace(dir, entries, entry.name)) continue;
      await walk(join(dir, entry.name));
    }
  };
  await walk(root);
  return out;
}

async function preserveFailedWorkspace(
  workspace: ProvisionedWorkspace,
  repeatDir: string,
  secrets: SecretRegistry,
  reason: "failing" | "deferred",
): Promise<void> {
  await sanitizeWorkspaceOrRemove(workspace, secrets);
  const dest = join(repeatDir, "workspace");
  try {
    await rename(workspace.runDir, dest);
  } catch (renameError) {
    // rename fails across filesystems (tmpdir vs results volume) — copy instead.
    try {
      await cp(workspace.runDir, dest, { recursive: true });
    } catch (copyError) {
      const errors: unknown[] = [renameError, copyError];
      try {
        await sanitizeAndRemovePath(
          dest,
          () => rm(dest, { recursive: true, force: true }),
          secrets,
        );
      } catch (partialCleanupError) {
        errors.push(partialCleanupError);
      }
      throw new ArtifactCleanupError(
        "failed workspace could not be preserved safely",
        new AggregateError(errors, "workspace rename, copy, or partial-copy cleanup failed"),
      );
    }
    try {
      await workspace.cleanup();
    } catch (cleanupError) {
      throw new ArtifactCleanupError(
        "failed workspace source cleanup failed after preservation",
        cleanupError,
      );
    }
  }
  const label = reason === "deferred"
    ? "agent workspace preserved for deferred grading"
    : "failing workspace preserved";
  process.stderr.write(`[metabench] ${label} at ${dest}\n`);
}

async function sanitizeWorkspaceOrRemove(
  workspace: ProvisionedWorkspace,
  secrets: SecretRegistry,
): Promise<void> {
  await sanitizePathOrRemove(workspace.runDir, workspace.cleanup, secrets);
}

async function sanitizeAndRemoveWorkspace(
  workspace: ProvisionedWorkspace,
  secrets: SecretRegistry,
): Promise<void> {
  await sanitizeAndRemovePath(workspace.runDir, workspace.cleanup, secrets);
}

async function sanitizeAndRemovePath(
  root: string,
  cleanup: () => Promise<void>,
  secrets: SecretRegistry,
): Promise<void> {
  await sanitizePathOrRemove(root, cleanup, secrets);
  try {
    await cleanup();
  } catch (cleanupError) {
    throw new ArtifactCleanupError(
      "temporary artifact cleanup failed after sanitization",
      cleanupError,
    );
  }
}

async function sanitizePathOrRemove(
  root: string,
  cleanup: () => Promise<void>,
  secrets: SecretRegistry,
): Promise<void> {
  try {
    await sanitizeDirectory(root, secrets);
  } catch {
    try {
      await cleanup();
    } catch (cleanupError) {
      throw new ArtifactCleanupError(
        "temporary artifact could be neither sanitized nor removed",
        new AggregateError(
          [new Error("temporary artifact sanitization failed"), cleanupError],
          "temporary artifact sanitization and cleanup both failed",
        ),
      );
    }
    throw new Error("temporary artifact sanitization failed; the unsanitized artifact was removed instead");
  }
}

class ArtifactCleanupError extends Error {
  constructor(message: string, cause: unknown) {
    super(message, { cause });
    this.name = "ArtifactCleanupError";
  }
}

// --verify-judge found two different verdicts for the same agent output. This
// aborts the run instead of becoming one more infra_error repeat, which would
// silently drop the nondeterministic repeats from the denominator.
export class JudgeNondeterminismError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "JudgeNondeterminismError";
  }
}

function safeArtifactPath(
  repeatDir: string,
  absolutePath: string,
  key: string,
): Record<string, string> {
  const path = isAbsolute(absolutePath) ? relative(repeatDir, absolutePath) : absolutePath;
  if (!path || isAbsolute(path) || path === ".." || path.startsWith(`..${sep}`)) {
    return {};
  }
  return { [key]: path };
}

// Composite fingerprint of the benchmark dir. The legacy suite _shared/ dir is
// included when present for backward compatibility.
// Used both as result provenance (benchmark.content_sha) and as the per-repeat
// tamper baseline around trusted adapters that can see benchmarkDir.
async function fingerprintBenchmarkContext(loaded: LoadedManifest): Promise<string> {
  const benchSha = await fingerprintDirectory(loaded.dir);
  const sharedDir = join(dirname(loaded.dir), "_shared");
  const sharedSha = await fingerprintOptionalDirectory(sharedDir);
  return createHash("sha256").update(`${benchSha}|${sharedSha}`).digest("hex").slice(0, 16);
}

export async function fingerprintOptionalDirectory(dir: string): Promise<string> {
  try {
    if ((await stat(dir)).isDirectory()) return fingerprintDirectory(dir);
  } catch {
    // Docker creates absent bind-mount directories; missing and empty must match.
  }
  return createHash("sha256").digest("hex").slice(0, 16);
}

// Recorded as `metabench.commit` only when the package root IS a git checkout's
// top level: an npm install inside some other repo (or a user benchmark under a
// project's .metabench/) would otherwise report that repo's HEAD.
export async function metabenchCommitSha(root = metabenchPackageRoot()): Promise<string | undefined> {
  const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd: root, timeoutMs: 10_000 });
  if (top.exitCode !== 0) return undefined;
  try {
    if ((await realpath(top.stdout.trim())) !== (await realpath(root))) return undefined;
  } catch {
    return undefined;
  }
  return gitCommitSha(root);
}

async function gitCommitSha(dir: string): Promise<string | undefined> {
  const res = await exec("git", ["rev-parse", "HEAD"], { cwd: dir, timeoutMs: 10_000 });
  if (res.exitCode === 0) {
    const sha = res.stdout.trim();
    if (/^[0-9a-f]{40}$/.test(sha)) return sha;
  }
  return undefined;
}

async function fileSha(path: string): Promise<string> {
  const buf = await readFile(path);
  return createHash("sha256").update(buf).digest("hex");
}

async function fingerprintDirectory(root: string): Promise<string> {
  const files: { rel: string; sha: string }[] = [];
  await walkFingerprint(root, root, files);
  files.sort((a, b) => a.rel.localeCompare(b.rel));
  const composite = createHash("sha256");
  for (const f of files) {
    composite.update(f.rel);
    composite.update(":");
    composite.update(f.sha);
    composite.update("\n");
  }
  return composite.digest("hex").slice(0, 16);
}

async function walkFingerprint(root: string, dir: string, out: { rel: string; sha: string }[]): Promise<void> {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (shouldIgnore(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      await walkFingerprint(root, full, out);
    } else if (entry.isFile()) {
      out.push({ rel: relative(root, full), sha: await fileSha(full) });
    }
  }
}
