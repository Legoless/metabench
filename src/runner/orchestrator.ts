import { createHash, randomBytes } from "node:crypto";
import { cp, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { composeHarnessPrompt, completionContractExample } from "../adapters/completion.js";
import type { HarnessAdapter, AdapterRunResult } from "../adapters/types.js";
import {
  findTrack,
  resolveDockerConfig,
  resolveNetworkPolicy,
  type DockerConfig,
  type LoadedManifest,
  type ResolvedNetworkPolicy,
  type Track,
} from "../benchmarks/manifest.js";
import { writePromptSnapshot } from "../benchmarks/prompt.js";
import { summarize, type RunSummary } from "../results/aggregate.js";
import {
  TestResultSchema,
  type AgentClaim,
  type HarnessPluginProvenance,
  type TestResultJson,
  type RunResult,
} from "../results/schema.js";
import { writeResult } from "../results/writer.js";
import { generateRunId, hostInfo } from "../util/env.js";
import { exec, runShell, type ExecResult } from "../util/exec.js";
import { budgetsFromManifest } from "./budgets.js";
import {
  buildImage,
  ensureDockerAvailable,
  runInContainer,
  type DockerImageIdentity,
} from "./docker.js";
import {
  assertStageExit,
  expandCommand,
  parseOutput,
  planStage,
  StageError,
  stageTimeoutMs,
  type StageIsolation,
} from "./stage.js";
import {
  diffWorkspace,
  provisionWorkspace,
  snapshotDirectory,
  type ProvisionedWorkspace,
  type WorkspaceDiff,
} from "./workspace.js";
import { materializeRepo, type MaterializedRepo } from "./repo.js";
import { shouldIgnore } from "./ignore.js";
import { deriveInputsFile } from "./inputs.js";
import { generateInputs } from "./generate-inputs.js";
import { buildAllowlist } from "./network-allowlist.js";
import { countDenied, startEgressGateway, type EgressGateway } from "./docker-network.js";
import { computeCost, loadPricingTable, priceFor, type PricingTable } from "../results/pricing.js";

export interface OrchestratorOptions {
  loaded: LoadedManifest;
  adapter: HarnessAdapter;
  trackId?: string;
  resultsRoot: string;
  metabenchVersion: string;
  rebenchReference: boolean;
  repeat: number;
  docker: boolean;
  // Force real harness CLIs into the Docker launch path when the selected
  // benchmark has Docker enabled. Trusted adapters such as echo do not run an
  // agent CLI and are left on the host path.
  harnessSandbox?: boolean;
}

export interface RepeatedResult {
  summary: RunSummary;
  runs: RunResult[];
  resultDir: string;
}

// Everything a stage needs to know about how this run executes. Built once in
// runBenchmark and threaded as a single value instead of positional params.
interface RunCtx {
  loaded: LoadedManifest;
  track: Track;
  dockerEnabled: boolean;
  dockerCfg: DockerConfig | undefined;
  image: DockerImageIdentity | undefined;          // agent-stage image
  referenceImage: DockerImageIdentity | undefined; // trusted reference image
  // Agent-phase network policy + the live egress gateway (present only when the
  // policy is restricted; the gateway runs for the whole repeat loop).
  netPolicy: ResolvedNetworkPolicy;
  containerize: boolean; // agent runs in a container (restricted egress OR sandbox)
  gateway: EgressGateway | undefined;
  networkDns: string | undefined; // optional black-hole DNS for the agent container
  pricing: PricingTable; // for the independently-computed cost
}

export async function runBenchmark(opts: OrchestratorOptions): Promise<RepeatedResult> {
  const { loaded, adapter } = opts;
  const { manifest } = loaded;
  const track = findTrack(manifest, opts.trackId);
  const runId = generateRunId();

  const resultDir = join(opts.resultsRoot, runId, manifest.suite, manifest.task);
  await mkdir(resultDir, { recursive: true });

  // Determine docker state once and build the image up front (memoized in
  // docker.ts), so the same toolchain serves every repeat's grading stages and
  // build time is not charged to any stage timeout.
  const dockerCfg = resolveDockerConfig(manifest, track);
  const dockerEnabled = opts.docker && !!dockerCfg && dockerCfg.enabled !== false;

  // Agent-phase network policy. A restricted mode runs the agent inside an
  // airtight egress-gateway container and therefore REQUIRES docker — fail loud
  // rather than silently downgrade to the unsandboxed host path (which would make
  // execution.network.enforced a lie).
  const baseNetPolicy = resolveNetworkPolicy(manifest, track);
  const netPolicy = {
    ...baseNetPolicy,
    sandbox: baseNetPolicy.sandbox || (opts.harnessSandbox === true && dockerEnabled && !adapter.trusted),
  };
  // The agent runs in a container when egress is restricted (mode != open) OR
  // sandbox is set (filesystem isolation only). Either way requires docker —
  // fail loud rather than silently run unsandboxed on the host.
  const containerize = !adapter.trusted && (netPolicy.mode !== "open" || netPolicy.sandbox);
  if (containerize && !dockerEnabled) {
    const why = netPolicy.mode !== "open" ? `agent network mode "${netPolicy.mode}"` : "network.sandbox";
    throw new Error(
      `[metabench] benchmark requests ${why}, which runs the agent in a container and requires docker, ` +
        `but docker is disabled (--no-docker or docker.enabled=false). Re-run with ` +
        `docker enabled, or set network.mode "open" with sandbox false.`,
    );
  }
  const networkDns = process.env.METABENCH_NETWORK_DNS?.trim() || undefined;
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
  } else {
    process.stderr.write(
      "[metabench] WARNING: docker sandbox disabled — stages run on the host with NO isolation " +
        "(the agent's code can see the reference and fixtures); results are recorded with " +
        "execution.docker_enabled=false and are not comparable to sandboxed runs\n",
    );
  }

  const ctx: RunCtx = {
    loaded,
    track,
    dockerEnabled,
    dockerCfg,
    image,
    referenceImage,
    netPolicy,
    containerize,
    gateway: undefined,
    networkDns,
    pricing: loadPricingTable(process.env),
  };

  // Provenance, computed once per run: benchmark-repo commit (best effort), a
  // content fingerprint of the benchmark dir (also the tamper
  // baseline for every repeat), the manifest sha, and the harness version.
  const benchmarkCommit = await gitCommitSha(loaded.dir);
  const benchmarkFingerprint = await fingerprintBenchmarkContext(loaded);
  const manifestSha = await fileSha(loaded.manifestPath);
  // describe() runs once, OUTSIDE the timed loop. Pass the network mode so a
  // restricted harness builds its container image + synthesizes its config dir
  // here (not charged to a repeat's measured cost).
  const harnessVersion = (
    await adapter.describe({ network: { mode: netPolicy.mode, sandbox: netPolicy.sandbox } })
  ).version;

  // Materialize the optional workspace git repo ONCE on the host (clone +
  // checkout + history erasure), then hand the same checkout to every repeat —
  // cloning per repeat would re-hit the network and redo history erasure for no
  // benefit. Each repeat still gets an independent copy (see provisionWorkspace).
  // repoCacheDir is assigned INSIDE the try so the finally also reaps a clone that
  // failed partway through materialization (it would otherwise orphan a tmpdir).
  let materializedRepo: MaterializedRepo | undefined;
  let repoCacheDir: string | undefined;
  const runs: RunResult[] = [];
  try {
    // Bring up the airtight egress gateway once for the whole repeat loop. The
    // allowlist is the resolved hosts for this mode + harness; the agent
    // containers (started per repeat by the adapter) attach to its internal
    // network and can reach nothing but the proxy.
    if (netPolicy.mode !== "open") {
      const allow = buildAllowlist(netPolicy, adapter.name, process.env);
      ctx.gateway = await startEgressGateway({ runId, allow, auditLogDir: resultDir });
      process.stderr.write(
        `[metabench] egress gateway up: mode=${netPolicy.mode}, ${allow.length} allowed host(s), ` +
          `network=${ctx.gateway.networkName}\n`,
      );
    }

    if (track.workspace_repo) {
      repoCacheDir = join(tmpdir(), `metabench-${runId}-repo-src`);
      if (track.workspace_repo.history === "keep") {
        process.stderr.write(
          "[metabench] WARNING: workspace_repo.history=keep — full git history is exposed to the " +
            "agent, which can mine prior commits for the answer; this defeats the anti-cheat " +
            'guarantee. Results are flagged execution.workspace_repo.history="keep".\n',
        );
      }
      materializedRepo = await materializeRepo({
        source: track.workspace_repo.source,
        ...(track.workspace_repo.ref ? { ref: track.workspace_repo.ref } : {}),
        history: track.workspace_repo.history,
        destDir: repoCacheDir,
        benchmarkDir: loaded.dir,
      });
      process.stderr.write(
        `[metabench] workspace_repo materialized: ${materializedRepo.resolvedSource}` +
          `${materializedRepo.ref ? `@${materializedRepo.ref}` : ""} -> ` +
          `${materializedRepo.resolvedCommit.slice(0, 12)} (history=${materializedRepo.history})\n`,
      );
    }

    for (let i = 0; i < opts.repeat; i++) {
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
          benchmarkCommit,
          benchmarkFingerprint,
          manifestSha,
          materializedRepo,
        });
        runs.push(result);
        process.stderr.write(
          `[metabench] repeat ${i + 1}/${opts.repeat}: ` +
            `completion=${result.correctness.completion.toFixed(1)}% ` +
            `cost=$${result.run_cost.cost_usd.toFixed(4)}\n`,
        );
      } catch (err) {
        // An infra error in one repeat must not discard the others: record a
        // degenerate result and keep going. Completed repeats stay aggregatable.
        const message = err instanceof Error ? (err.stack ?? err.message) : String(err);
        await writeFile(
          join(repeatDir, "error.json"),
          JSON.stringify({ error: message }, null, 2) + "\n",
          "utf8",
        );
        await writePromptSnapshot(join(repeatDir, "prompt-snapshot.json"), loaded.promptArtifact).catch(
          () => undefined,
        );
        const result = infraErrorResult({
          ctx,
          adapterName: adapter.name,
          pluginProvenance: adapter.plugins,
          runId,
          repeatIndex: i,
          metabenchVersion: opts.metabenchVersion,
          harnessVersion,
          benchmarkCommit,
          benchmarkFingerprint,
          manifestSha,
          materializedRepo,
          error: message,
        });
        await writeResult(join(repeatDir, "result.json"), result);
        runs.push(result);
        process.stderr.write(
          `[metabench] repeat ${i + 1}/${opts.repeat} failed (infra_error): ${message.split("\n")[0]}\n`,
        );
      }
    }
  } finally {
    // Tear the egress gateway (proxy container + internal network) down whether
    // the loop completed, threw, or a repeat timed out.
    if (ctx.gateway) {
      try {
        await ctx.gateway.teardown();
      } catch (err) {
        process.stderr.write(
          `[metabench] WARNING: egress gateway teardown failed: ${(err as Error).message}\n`,
        );
      }
    }
    // Drop the shared repo checkout once every repeat has copied from it (kept
    // for debugging when the workspace is explicitly retained).
    if (repoCacheDir && process.env.METABENCH_KEEP_WORKSPACE !== "1") {
      await rm(repoCacheDir, { recursive: true, force: true });
    }
  }

  const summary = summarize(runs);
  await writeFile(join(resultDir, "summary.json"), JSON.stringify(summary, null, 2) + "\n", "utf8");
  if (runs.every((r) => r.run_cost.exit_reason === "infra_error")) {
    throw new Error(
      `all ${opts.repeat} repeat(s) failed with infra errors — see ${resultDir} (summary.json was still written)`,
    );
  }
  return { summary, runs, resultDir };
}

interface RunOnceOptions {
  ctx: RunCtx;
  adapter: HarnessAdapter;
  runId: string;
  repeatIndex: number;
  repeatDir: string;
  metabenchVersion: string;
  harnessVersion: string;
  benchmarkCommit: string | undefined;
  benchmarkFingerprint: string;
  manifestSha: string;
  materializedRepo: MaterializedRepo | undefined;
}

async function runOnce(opts: RunOnceOptions): Promise<RunResult> {
  const { ctx, adapter, repeatDir } = opts;
  const { loaded, track } = ctx;
  const { manifest, prompt } = loaded;

  const workspace = await provisionWorkspace(
    {
      ...(opts.materializedRepo ? { repoDir: opts.materializedRepo.dir } : {}),
      ...(track.workspace_template
        ? { templateDir: join(loaded.dir, track.workspace_template) }
        : {}),
    },
    `${opts.runId}-${opts.repeatIndex}`,
  );

  let succeeded = false;
  try {
    const preSnapshot = await snapshotDirectory(workspace.workDir);
    await writePromptSnapshot(join(repeatDir, "prompt-snapshot.json"), loaded.promptArtifact);
    const harnessPrompt = composeHarnessPrompt(
      prompt,
      completionContractExample(track.language, track.agent_must_produce),
    );

    const adapterStart = process.hrtime.bigint();
    const adapterResult = await adapter.run({
      prompt: harnessPrompt,
      workspaceDir: workspace.workDir,
      // The benchmark dir holds the reference and judge scripts — only trusted
      // adapters (echo) may see it; a real harness must solve blind.
      ...(adapter.trusted ? { benchmarkDir: loaded.dir } : {}),
      manifest,
      track,
      budgets: budgetsFromManifest(manifest),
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
      },
    });
    // Authoritative cost wall clock, measured here — the harness-reported figure
    // is kept alongside for cross-checking but is not the scored number.
    const measuredWallClockSeconds = Number(process.hrtime.bigint() - adapterStart) / 1e9;

    // Tamper check: the agent runs unsandboxed on the host, where the benchmark
    // dir and the suite fixtures are mutable. If either changed during the run,
    // the judge scripts and answers can no longer be trusted — skip grading.
    const postFingerprint = await fingerprintBenchmarkContext(loaded);
    const fingerprintOk = postFingerprint === opts.benchmarkFingerprint;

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
    const completionPath = adapterResult.completion
      ? join(repeatDir, "completion.json")
      : undefined;

    const allMissing = missingOnDisk.length === track.agent_must_produce.length;
    const skipReason = !fingerprintOk
      ? "benchmark directory modified during the agent run (tamper check failed)"
      : !agentClaim.contract_valid
        ? `completion contract invalid: ${agentClaim.errors.join("; ")}`
        : allMissing
          ? "no agent_must_produce files exist after run"
          : undefined;

    // Isolated model: the agent's code runs in a sandbox with no reference and no
    // expected outputs (respond), then a separate trusted step compares against
    // the fixtures (judge). Legacy model: a single test_command that both runs the
    // agent's code and judges it — only safe when no answers are present.
    const isolated = !!(track.respond_command && track.judge_command);

    let testJson: TestResultJson;
    if (skipReason) {
      testJson = await writeSkippedTest(testRawPath, skipReason);
    } else if (isolated) {
      testJson = await runRespondJudge(ctx, workspace.workDir, repeatDir, testRawPath);
    } else {
      try {
        testJson = await runTestCommand(ctx, workspace.workDir, testRawPath, completionPath);
      } catch (err) {
        // The legacy test stage executes the agent's code: a contract violation
        // (non-zero exit, timeout) is an agent failure scored zero, not infra.
        if (!(err instanceof StageError)) throw err;
        testJson = await writeSkippedTest(testRawPath, `test stage failed: ${err.message}`);
      }
    }

    const measurementSkip = skipReason ?? testJson.skipped_reason;

    const fixturesTotal = testJson.total ?? 0;
    const fixturesPassed = testJson.passed ?? 0;
    const fixturesFailed = testJson.failed ?? 0;
    const passRate = fixturesTotal > 0 ? fixturesPassed / fixturesTotal : 0;
    const completion = deriveCompletion(testJson, passRate);

    // Agent-phase network provenance (read the proxy audit log for the DENY count).
    const proxyDenied = ctx.gateway
      ? countDenied(await readFile(ctx.gateway.auditLogPath, "utf8").catch(() => ""))
      : 0;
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

    const result: RunResult = {
      schema: "metabench/result/v1",
      run_id: opts.runId,
      repeat_index: opts.repeatIndex,
      timestamp: new Date().toISOString(),
      metabench: {
        version: opts.metabenchVersion,
        ...(opts.benchmarkCommit ? { commit: opts.benchmarkCommit } : {}),
      },
      host: hostInfo(),
      benchmark: {
        suite: manifest.suite,
        task: manifest.task,
        track: track.id,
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
        version: opts.harnessVersion,
        ...(adapterResult.modelId ? { model: adapterResult.modelId } : {}),
        ...(adapterResult.extra?.model_unrecognized === true ? { model_unrecognized: true } : {}),
        ...(adapterResult.plugins ? { plugins: adapterResult.plugins } : {}),
      },
      execution: buildExecution(ctx, isolated, fingerprintOk, opts.materializedRepo, networkProv),
      run_cost: buildRunCost(
        adapterResult,
        agentClaim,
        measurementSkip,
        measuredWallClockSeconds,
        adapterResult.modelId,
        ctx.pricing,
      ),
      agent_claim: agentClaim,
      correctness: {
        fixtures_total: fixturesTotal,
        fixtures_passed: fixturesPassed,
        fixtures_failed: fixturesFailed,
        pass_rate: passRate,
        completion,
        ...(typeof testJson.score === "number" ? { score: testJson.score } : {}),
        ...(testJson.score_label ? { score_label: testJson.score_label } : {}),
        missing_required_files: missingOnDisk,
        failures: testJson.failures ?? [],
      },
      artifacts: {
        test_raw: "test-result.json",
        ...(adapterResult.rawTranscriptPath ? { transcript: adapterResult.rawTranscriptPath } : {}),
        ...(completionPath ? { completion: "completion.json" } : {}),
        prompt_snapshot: "prompt-snapshot.json",
      },
    };

    await writeResult(join(repeatDir, "result.json"), result);
    succeeded = true;
    return result;
  } finally {
    if (process.env.METABENCH_KEEP_WORKSPACE === "1") {
      // explicit keep: leave the workspace in the tmpdir
    } else if (succeeded) {
      await workspace.cleanup();
    } else {
      // A failing repeat's workspace is the primary debugging artifact — move it
      // into the repeat dir instead of deleting it.
      await preserveFailedWorkspace(workspace, repeatDir);
    }
  }
}

// benchmark.content_sha must change whenever the benchmark files, resolved prompt,
// or agent starting workspace changes. For a static workspace_template the
// fingerprint of the benchmark dir covers the files, but a workspace_repo base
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

// The honest agent-phase network provenance. "open" records the unsandboxed host
// path (enforced:false); a restricted mode records the airtight gateway and is
// enforced whenever the gateway actually ran (it always does for a restricted
// run — the orchestrator errors out before the loop otherwise).
function networkBlock(
  ctx: RunCtx,
  o: { proxyDenied: number; imageRef?: string; imageId?: string },
): RunResult["execution"]["network"] {
  if (ctx.netPolicy.mode === "open") {
    return { mode: "open", enforcement: "host", enforced: false, allow: [], proxy_denied: 0 };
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

function buildExecution(
  ctx: RunCtx,
  isolated: boolean,
  fingerprintOk?: boolean, // omitted when the tamper check never ran (infra-error repeats)
  repo?: MaterializedRepo,
  network?: RunResult["execution"]["network"],
): RunResult["execution"] {
  return {
    docker_enabled: ctx.dockerEnabled,
    // The sandbox guarantee is docker-only: respond/judge on the host is not isolation.
    isolated: isolated && ctx.dockerEnabled,
    // The agent CLI ran in a container (only /workspace mounted — it could not
    // read the benchmark reference/fixtures). Orthogonal to the network policy.
    harness_sandboxed: ctx.containerize,
    ...(network ? { network } : {}),
    ...(fingerprintOk === undefined ? {} : { benchmark_fingerprint_ok: fingerprintOk }),
    ...(ctx.image ? { image_ref: ctx.image.ref, image_id: ctx.image.id } : {}),
    ...(ctx.referenceImage
      ? { reference_image_ref: ctx.referenceImage.ref, reference_image_id: ctx.referenceImage.id }
      : {}),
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

function buildRunCost(
  r: AdapterRunResult,
  claim: AgentClaim,
  skippedReason: string | undefined,
  measuredWallClockSeconds: number,
  modelId: string | undefined,
  pricing: PricingTable,
): RunResult["run_cost"] {
  let exit: string = r.exitReason;
  // Promote a successful adapter run to agent_error when measurement could not
  // proceed: invalid contract, tamper-check failure, missing required files, or
  // an agent-stage contract violation.
  if (exit === "success" && (!claim.contract_valid || skippedReason)) {
    exit = "agent_error";
  }
  const cost: RunResult["run_cost"] = {
    wall_clock_seconds: measuredWallClockSeconds,
    adapter_reported_wall_clock_seconds: r.wallClockSeconds,
    tokens_in: r.tokensIn,
    tokens_out: r.tokensOut,
    cache_read_tokens: r.cacheReadTokens,
    cache_creation_tokens: r.cacheCreationTokens,
    cost_usd: r.costUsd,
    usage_source: "harness_reported",
    exit_reason: exit,
  };
  // Independently computed cost (consistent across harnesses) when the model is
  // priced. Left absent (consumers fall back to cost_usd) for unknown models.
  const price = priceFor(modelId, pricing.rules);
  if (price && modelId) {
    cost.computed_cost_usd = computeCost(
      {
        tokens_in: r.tokensIn,
        tokens_out: r.tokensOut,
        cache_read_tokens: r.cacheReadTokens,
        cache_creation_tokens: r.cacheCreationTokens,
      },
      price,
    );
    cost.cost_pricing = { model: modelId, source: pricing.source, as_of: pricing.asOf };
  }
  return cost;
}

function infraErrorResult(params: {
  ctx: RunCtx;
  adapterName: string;
  pluginProvenance: HarnessPluginProvenance | undefined;
  runId: string;
  repeatIndex: number;
  metabenchVersion: string;
  harnessVersion: string;
  benchmarkCommit: string | undefined;
  benchmarkFingerprint: string;
  manifestSha: string;
  materializedRepo: MaterializedRepo | undefined;
  error: string;
}): RunResult {
  const { ctx } = params;
  const isolated = !!(ctx.track.respond_command && ctx.track.judge_command);
  return {
    schema: "metabench/result/v1",
    run_id: params.runId,
    repeat_index: params.repeatIndex,
    timestamp: new Date().toISOString(),
    metabench: {
      version: params.metabenchVersion,
      ...(params.benchmarkCommit ? { commit: params.benchmarkCommit } : {}),
    },
    host: hostInfo(),
    benchmark: {
      suite: ctx.loaded.manifest.suite,
      task: ctx.loaded.manifest.task,
      track: ctx.track.id,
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
      version: params.harnessVersion,
      ...(params.pluginProvenance ? { plugins: params.pluginProvenance } : {}),
    },
    execution: buildExecution(
      ctx,
      isolated,
      undefined,
      params.materializedRepo,
      networkBlock(ctx, { proxyDenied: 0 }),
    ),
    run_cost: {
      wall_clock_seconds: 0,
      adapter_reported_wall_clock_seconds: 0,
      tokens_in: 0,
      tokens_out: 0,
      cache_read_tokens: 0,
      cache_creation_tokens: 0,
      cost_usd: 0,
      usage_source: "harness_reported",
      exit_reason: "infra_error",
    },
    agent_claim: {
      contract_present: false,
      contract_valid: false,
      errors: [],
      implementations: [],
      files_unverified: [],
    },
    correctness: {
      fixtures_total: 0,
      fixtures_passed: 0,
      fixtures_failed: 0,
      pass_rate: 0,
      completion: 0,
      missing_required_files: [],
      failures: [],
    },
    artifacts: { test_raw: "test-result.json", prompt_snapshot: "prompt-snapshot.json" },
    error: params.error.slice(0, 4000),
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

interface StageExecOptions {
  label: string;
  image: DockerImageIdentity | undefined; // agent image or reference image
  hostWorkspaceDir: string;               // provisioned agent workspace OR reference dir
  command: string;                        // manifest command template
  outPath: string;
  timeoutMs: number;
  extraEnv?: Record<string, string>;      // e.g. METABENCH_COMPLETION, METABENCH_RESPONSES
  isolation?: StageIsolation;
  inputsFile?: string;                    // host path; exposed as METABENCH_INPUTS
}

// Empty directory mounted over /benchmark/reference to hide the reference from
// containers that run the agent's code. Created on demand, reused (stays empty).
const MASK_DIR = join(tmpdir(), "metabench-empty-mask");

// Single execution seam shared by every stage. The docker branch is composed by
// the pure planStage() (unit-tested isolation invariants); the host branch
// (--no-docker) has no isolation guarantee. Either way the shell contract is
// enforced here: a stage that times out or exits non-zero throws StageError.
async function execStage(ctx: RunCtx, opts: StageExecOptions): Promise<ExecResult> {
  const isolation = opts.isolation ?? {};
  const extraEnv = opts.extraEnv ?? {};

  let res: ExecResult;
  if (!ctx.dockerEnabled || !opts.image) {
    // HOST PATH — no container isolation (use docker for the isolation guarantee).
    const cmd = expandCommand(opts.command, {
      workspace: opts.hostWorkspaceDir,
      reference_workspace: opts.hostWorkspaceDir,
    });
    const env: Record<string, string> = {
      METABENCH_OUT: opts.outPath,
      METABENCH_WORKSPACE: opts.hostWorkspaceDir,
      ...(opts.inputsFile ? { METABENCH_INPUTS: opts.inputsFile } : {}),
      ...extraEnv,
    };
    res = await runShell(cmd, { cwd: ctx.loaded.dir, env, timeoutMs: opts.timeoutMs });
  } else {
    await mkdir(MASK_DIR, { recursive: true });
    const plan = planStage({
      benchmarkDir: ctx.loaded.dir,
      hostWorkspaceDir: opts.hostWorkspaceDir,
      commandTemplate: opts.command,
      outPath: opts.outPath,
      extraEnv,
      isolation,
      ...(opts.inputsFile ? { inputsFile: opts.inputsFile } : {}),
      extraMounts: ctx.dockerCfg?.mounts ?? [],
      extraRunArgs: ctx.dockerCfg?.run_args ?? [],
      maskDir: MASK_DIR,
    });
    res = await runInContainer(
      {
        benchmarkDir: ctx.loaded.dir,
        command: plan.command,
        mounts: plan.mounts,
        env: plan.env,
        workdir: plan.workdir,
        runArgs: plan.runArgs,
        timeoutMs: opts.timeoutMs,
      },
      opts.image,
    );
  }

  assertStageExit(opts.label, res);
  return res;
}

async function runTestCommand(
  ctx: RunCtx,
  workspaceDir: string,
  outPath: string,
  completionPath: string | undefined,
): Promise<TestResultJson> {
  const res = await execStage(ctx, {
    label: "test",
    image: ctx.image,
    hostWorkspaceDir: workspaceDir,
    command: ctx.track.test_command!, // legacy path is only reached when test_command is defined
    outPath,
    timeoutMs: stageTimeoutMs(ctx.track, "test"),
    extraEnv: completionPath ? { METABENCH_COMPLETION: completionPath } : {},
    isolation: ctx.track.test_command?.startsWith("judge/run.sh")
      ? { mountWorkspace: true, mountShared: false, maskReference: false, networkNone: true }
      : undefined,
  });
  return parseOutput(outPath, res, TestResultSchema, "test");
}

// Respond — isolated: runs the agent's code with NO reference, NO answers.
// Returns undefined on success; a skipped TestResultJson when the agent's code
// violated the contract (build failure, crash, timeout) — that is an agent
// failure scored zero, not an infra error.
async function runRespondStage(
  ctx: RunCtx,
  workspaceDir: string,
  inputsPath: string,
  outputsPath: string,
  testOutPath: string,
): Promise<TestResultJson | undefined> {
  let res: ExecResult;
  try {
    res = await execStage(ctx, {
      label: "respond",
      image: ctx.image,
      hostWorkspaceDir: workspaceDir,
      command: ctx.track.respond_command!,
      outPath: outputsPath,
      timeoutMs: stageTimeoutMs(ctx.track, "respond"),
      isolation: { mountWorkspace: true, mountShared: false, maskReference: true, networkNone: true },
      inputsFile: inputsPath,
    });
  } catch (err) {
    if (!(err instanceof StageError)) throw err;
    return writeSkippedTest(testOutPath, `respond stage failed: ${err.message}`);
  }
  try {
    await stat(outputsPath);
  } catch {
    // Exited 0 but wrote nothing: a benchmark-script bug, not an agent failure.
    throw new Error(
      `respond step did not write ${outputsPath}.\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`,
    );
  }
  return undefined;
}

// Judge — trusted: compares respond outputs to the fixtures or oracle truth;
// NO workspace mounted (the agent's code never runs alongside the answers) and
// no egress (it only reads local files).
async function runJudgeStage(
  ctx: RunCtx,
  workspaceDir: string,
  testOutPath: string,
  extraEnv: Record<string, string>,
): Promise<TestResultJson> {
  const res = await execStage(ctx, {
    label: "judge",
    image: ctx.image,
    hostWorkspaceDir: workspaceDir,
    command: ctx.track.judge_command!,
    outPath: testOutPath,
    timeoutMs: stageTimeoutMs(ctx.track, "judge"),
    extraEnv,
    isolation: { mountWorkspace: false, mountShared: true, maskReference: false, networkNone: true },
  });
  return parseOutput(testOutPath, res, TestResultSchema, "judge");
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
  ctx: RunCtx,
  workspaceDir: string,
  repeatDir: string,
  testOutPath: string,
): Promise<TestResultJson> {
  const { loaded, track } = ctx;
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
    const skipped = await runRespondStage(ctx, workspaceDir, inputsPath, outputsPath, testOutPath);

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

    if (skipped) return skipped;

    // 4. Oracle — trusted: the REFERENCE workspace computes truth over the SAME
    // inputs.json in the reference image. The agent workspace is NEVER mounted
    // here; agent code never executes in the reference image.
    const truthPath = join(repeatDir, "truth.json");
    const miningkitHost = process.env.METABENCH_MININGKIT_PATH;
    const oracleExec = await execStage(ctx, {
      label: "oracle",
      image: ctx.referenceImage,
      hostWorkspaceDir: join(loaded.dir, "reference", track.id),
      command: track.reference.oracle_command,
      outPath: truthPath,
      timeoutMs: stageTimeoutMs(track, "oracle"),
      extraEnv: miningkitHost ? { METABENCH_MININGKIT_PATH: miningkitHost } : {},
      isolation: { mountWorkspace: true, mountShared: false, maskReference: false, networkNone: true },
      inputsFile: inputsPath,
    });
    try {
      await stat(truthPath);
    } catch {
      throw new Error(
        `oracle step did not write ${truthPath}.\nstdout:\n${oracleExec.stdout}\nstderr:\n${oracleExec.stderr}`,
      );
    }

    // 5. Judge — trusted: compares respond outputs to the reference truth by position.
    return runJudgeStage(ctx, workspaceDir, testOutPath, {
      METABENCH_RESPONSES: outputsPath,
      METABENCH_TRUTH: truthPath,
    });
  }

  // Default fixtures-compare path.
  // 1. Derive an inputs-only fixtures view (expected stripped) on the host.
  await deriveInputsFile(fixturesPath, inputsPath);

  // 2. Respond — isolated: runs the agent's code with NO reference, NO answers.
  const skipped = await runRespondStage(ctx, workspaceDir, inputsPath, outputsPath, testOutPath);
  if (skipped) return skipped;

  // 3. Judge — trusted: compares outputs to the fixtures.
  return runJudgeStage(ctx, workspaceDir, testOutPath, { METABENCH_RESPONSES: outputsPath });
}

function deriveCompletion(testJson: TestResultJson, passRate: number): number {
  const value = typeof testJson.completion === "number" ? testJson.completion : passRate * 100;
  return Math.max(0, Math.min(100, value));
}

async function writeSkippedTest(outPath: string, reason: string): Promise<TestResultJson> {
  const testJson: TestResultJson = {
    passed: 0,
    failed: 0,
    total: 0,
    failures: [],
    duration_seconds: 0,
    completion: 0,
    skipped_reason: reason,
  };
  await writeFile(outPath, JSON.stringify(testJson, null, 2) + "\n", "utf8");
  return testJson;
}

async function preserveFailedWorkspace(
  workspace: ProvisionedWorkspace,
  repeatDir: string,
): Promise<void> {
  const dest = join(repeatDir, "workspace");
  try {
    await rename(workspace.runDir, dest);
  } catch {
    // rename fails across filesystems (tmpdir vs results volume) — copy instead.
    try {
      await cp(workspace.runDir, dest, { recursive: true });
      await workspace.cleanup();
    } catch {
      process.stderr.write(`[metabench] failing workspace left at ${workspace.runDir}\n`);
      return;
    }
  }
  process.stderr.write(`[metabench] failing workspace preserved at ${dest}\n`);
}

// Composite fingerprint of the benchmark dir. The legacy suite _shared/ dir is
// included when present for backward compatibility.
// Used both as result provenance (benchmark.content_sha) and as the per-repeat
// tamper baseline around the unsandboxed agent run.
async function fingerprintBenchmarkContext(loaded: LoadedManifest): Promise<string> {
  const benchSha = await fingerprintDirectory(loaded.dir);
  let sharedSha = "";
  const sharedDir = join(dirname(loaded.dir), "_shared");
  try {
    if ((await stat(sharedDir)).isDirectory()) {
      sharedSha = await fingerprintDirectory(sharedDir);
    }
  } catch {
    // suite has no _shared dir
  }
  return createHash("sha256").update(`${benchSha}|${sharedSha}`).digest("hex").slice(0, 16);
}

async function gitCommitSha(dir: string): Promise<string | undefined> {
  const res = await exec("git", ["rev-parse", "HEAD"], { cwd: dir, timeoutMs: 10_000 });
  if (res.exitCode === 0) {
    const sha = res.stdout.trim();
    if (/^[0-9a-f]{40}$/.test(sha)) return sha;
  }
  return undefined;
}

// Docker tag safety; suite/task are already lowercase slugs, so this is defensive.
function sanitizeTag(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9._:/-]/g, "-");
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
