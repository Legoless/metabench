import { createWriteStream } from "node:fs";
import { appendFile, cp, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { StringDecoder } from "node:string_decoder";
import type { HarnessExecutionSettings, HarnessPluginProvenance } from "../results/schema.js";
import { parseCompletionFromText } from "./completion.js";
import {
  accumulateOpencodeUsage,
  buildOpencodeProvenance,
  describeOpencodeError,
  detectedProviderAuth,
  extractOpencodeText,
  hasOpencodeAuth,
  hasOpencodeError,
  mergeOpencodeSessionUsage,
  OPENCODE_SESSION_TOTALS_SQL,
  opencodeErrorsAfterFinalStop,
  opencodeSetupPlan,
  opencodeSettings,
  OPENCODE_PROVIDER_ENV,
  parseOpencodeEventLine,
  parseOpencodeEvents,
  planOpencodePlugins,
  planSkillInstalls,
  summarizeOpencodeSessions,
  type OpencodeSpec,
} from "./opencode-config.js";
import { ensureComposedAgentImage, resolveHarnessCliVersion } from "./harness-images.js";
import { extensionContentSha256 } from "./extension-provenance.js";
import { archiveHarnessSessions } from "./session-archive.js";
import {
  collectAuthEnv,
  collectSecretValues,
  launchHarness,
  toLaunchNetwork,
  waitForLaunchExit,
  type ConfigMount,
} from "./launch.js";
import type {
  AdapterRunInput,
  AdapterRunResult,
  DescribeContext,
  ExitReason,
  HarnessAdapter,
} from "./types.js";
import type { DockerImageIdentity } from "../runner/docker.js";
import {
  cloneCredentialHome,
  credentialFilePath,
  createHarnessHomeSeed,
  type HarnessHomeSeed,
} from "./harness-home.js";
import {
  createSecretRedactingTransform,
  registerSensitiveConfigValues,
  SecretRegistry,
} from "./secrets.js";
import { runSetupCommand } from "./setup-command.js";

// Where the host-built opencode home (config/, data/, opencode.json) is mounted
// in the agent container.
const CONTAINER_OPENCODE_HOME = "/harness-opencode";

export interface OpencodeAdapterOptions {
  env?: NodeJS.ProcessEnv;
  // opencode model in "provider/model" form.
  model?: string;
  binPath?: string;
  extraArgs?: string[];
  name?: string;
  // Arbitrary opencode config + skills/plugins/agent installed into an isolated home.
  spec?: OpencodeSpec;
  authEnv?: string[];
}

const OPENCODE_SETUP_TIMEOUT_MS = (() => {
  const v = Number(process.env.METABENCH_OPENCODE_SETUP_TIMEOUT_MS);
  return Number.isFinite(v) && v > 0 ? v : 300_000;
})();


// Read session_v2 from the run's isolated OpenCode 2.4+ store before the run
// home is deleted. Undefined when the store is absent (OpenCode 1.x/2.0 keep
// JSON storage) or unreadable; the streamed totals then stand alone.
export async function readOpencodeSessionRows(dbPath: string): Promise<unknown[] | undefined> {
  try {
    await stat(dbPath);
  } catch {
    return undefined;
  }
  try {
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(dbPath);
    try {
      return db.prepare(OPENCODE_SESSION_TOTALS_SQL).all();
    } finally {
      db.close();
    }
  } catch {
    return undefined;
  }
}
export class OpencodeAdapter implements HarnessAdapter {
  readonly name: string;
  private version: string | undefined;
  // Env that points opencode at the isolated config/data dirs (set during setup).
  private ocEnv: Record<string, string> = {};
  // The isolated home root (config/, data/, opencode.json) — mounted into the
  // agent container in containerize mode.
  private opencodeHome: string | undefined;
  private homeSeed: HarnessHomeSeed | undefined;
  private extProvenance: HarnessPluginProvenance | undefined;
  private setupPromise: Promise<void> | undefined;
  private setupContainerized: boolean | undefined;
  // Linux harness image holding the `opencode` CLI (containerize path only).
  private harnessImage: DockerImageIdentity | undefined;

  constructor(private readonly opts: OpencodeAdapterOptions = {}) {
    this.name = opts.name ?? "opencode";
    void this.settings;
  }

  get settings(): HarnessExecutionSettings {
    const env = this.opts.env ?? process.env;
    if (env.OPENCODE_CONFIG_CONTENT || env.OPENCODE_CONFIG) {
      throw new Error(`Missing or invalid effort setting for ${this.name}; use the managed harness configuration.`);
    }
    return opencodeSettings(this.opts.spec, this.opts.model ?? env.METABENCH_OPENCODE_MODEL, this.opts.extraArgs, this.name);
  }

  get plugins(): HarnessPluginProvenance | undefined {
    return this.extProvenance;
  }

  private bin(): string {
    return this.opts.binPath ?? process.env.METABENCH_OPENCODE_BIN ?? "opencode";
  }

  async describe(ctx?: DescribeContext): Promise<{ version: string }> {
    void this.settings;
    const containerize = !!ctx?.network && (ctx.network.mode !== "open" || !!ctx.network.sandbox);
    if (containerize && !this.harnessImage) {
      if (!ctx?.agentImage) {
        throw new Error(
          "[opencode] containerized run requires the benchmark agent-stage image " +
            "(DescribeContext.agentImage) to compose the agent image",
        );
      }
      this.harnessImage = await ensureComposedAgentImage(
        this.name,
        ctx.agentImage,
        process.env,
        ctx.benchmarkSlug ?? "",
      );
    }
    // The CLI version is locked (baked into the composed image), so it is known
    // without an `opencode --version` probe container.
    if (!this.version) {
      this.version = resolveHarnessCliVersion(this.name, process.env);
    }
    // Setup runs here (once, before the orchestrator's timed loop) so it is not
    // charged to the first repeat's wall-clock/cost. The isolated home is built
    // for every run (bare or augmented) so opencode never reads the host config.
    await this.ensureSetup(containerize);
    return { version: this.version };
  }

  private ensureSetup(containerize: boolean): Promise<void> {
    if (this.setupPromise && this.setupContainerized !== containerize) {
      return Promise.reject(new Error("[opencode] setup execution mode changed after initialization"));
    }
    this.setupContainerized = containerize;
    if (!this.setupPromise) this.setupPromise = this.doSetup(containerize);
    return this.setupPromise;
  }

  private async doSetup(containerize: boolean): Promise<void> {
    // The opencode harness always builds an isolated config/data home and
    // installs only the extensions the spec defines. Host state is excluded
    // except for the optional auth.json-only copy. See opencodeSetupPlan.
    const plan = opencodeSetupPlan(this.opts.spec);
    if (plan.prepareHome) await this.prepareHome();
    if (plan.installExtensions) await this.installExtensions(this.opts.spec!, containerize);
  }

  // Build the isolated home (config/, data/, opencode.json). Run for EVERY
  // opencode run so host config/sessions stay isolated; only standard auth.json
  // may be copied into the fresh data home.
  private async prepareHome(): Promise<void> {
    const spec = this.opts.spec;

    // The harness config stays isolated. Explicit provider env wins; otherwise
    // copy only the standard opencode auth.json into the isolated data home.
    const operatorDir = process.env.METABENCH_OPENCODE_HOME;
    const hasEnvAuth = detectedProviderAuth(process.env).length > 0;
    const seed = await createHarnessHomeSeed("opencode", {
      ...(operatorDir ? { sourceHome: operatorDir } : {}),
      copyAuth: !hasEnvAuth,
    });
    const home = seed.path;
    try {
      if (seed.copiedAuth) process.stderr.write("[opencode] setup: auth.json from file-backed login\n");
      if (!hasOpencodeAuth(process.env, spec, this.opts.authEnv) && !(await hasOpencodeHomeAuth(home))) {
        throw new Error(
          "[opencode] no provider auth found. Log in with opencode, set a provider key " +
            `(one of ${OPENCODE_PROVIDER_ENV.slice(0, 4).join(", ")}, …), define a provider, or provide ` +
            "METABENCH_OPENCODE_HOME.",
        );
      }

      const configHome = join(home, "config");
      const dataHome = join(home, "data");
      const configFile = join(home, "opencode.json");
      await mkdir(configHome, { recursive: true });
      await mkdir(dataHome, { recursive: true });
      // OpenCode 2.4+ starts a background service (`opencode serve --service`)
      // for any command run without --standalone, on a fixed port (49374 on the
      // latest channel), and the service outlives the command. From an isolated
      // home it cannot see the operator's own service and takes that port. A
      // disabled service in the isolated config makes every command run here
      // standalone, not only `run --standalone`.
      await mkdir(join(configHome, "opencode"), { recursive: true });
      await writeFile(join(configHome, "opencode", "service.json"), '{ "disabled": true }\n', "utf8");
      const config = { $schema: "https://opencode.ai/config.json", ...(spec?.config ?? {}) };
      await writeFile(configFile, JSON.stringify(config, null, 2) + "\n", "utf8");

      this.homeSeed = seed;
      this.opencodeHome = home;
      this.ocEnv = {
        OPENCODE_CONFIG_CONTENT: "",
        OPENCODE_CONFIG: configFile,
        XDG_CONFIG_HOME: configHome,
        XDG_DATA_HOME: dataHome,
      };
    } catch (error) {
      await seed.cleanup();
      throw error;
    }
  }

  private async installExtensions(spec: OpencodeSpec, containerize: boolean): Promise<void> {
    const bin = this.bin();
    const home = this.opencodeHome!;
    const configHome = join(home, "config");
    if (containerize && !this.harnessImage) throw new Error("[opencode] containerized setup requires a composed image");
    const setupHome = { hostDir: home, containerDir: CONTAINER_OPENCODE_HOME };
    const env = containerize
      ? {
          OPENCODE_CONFIG_CONTENT: "",
          OPENCODE_CONFIG: `${CONTAINER_OPENCODE_HOME}/opencode.json`,
          XDG_CONFIG_HOME: `${CONTAINER_OPENCODE_HOME}/config`,
          XDG_DATA_HOME: `${CONTAINER_OPENCODE_HOME}/data`,
        }
      : this.ocEnv;
    const secretEnv = collectAuthEnv(this.name, process.env, this.opts.authEnv);
    const setupSecrets = new SecretRegistry(
      collectSecretValues(this.name, process.env, this.opts.authEnv),
    );
    registerSensitiveConfigValues(setupSecrets, spec.config);

    // Skills are a filesystem drop: copy each SKILL.md dir into the isolated
    // global skills location, <XDG_CONFIG_HOME>/opencode/skills/<name>/.
    const skillInstalls = planSkillInstalls(spec.skills ?? [], join(configHome, "opencode"));
    const skillProvenance: HarnessPluginProvenance["skills"] = [];
    for (const sk of skillInstalls) {
      const src = resolve(sk.source);
      try {
        await stat(join(src, "SKILL.md"));
      } catch {
        throw new Error(`[opencode] skill "${sk.name}" source has no SKILL.md`);
      }
      process.stderr.write(`[opencode] setup: skill ${sk.name}\n`);
      await mkdir(dirname(sk.dest), { recursive: true });
      await cp(src, sk.dest, { recursive: true });
      skillProvenance.push({ name: sk.name, content_sha256: await extensionContentSha256(sk.dest) });
    }

    for (const cmd of planOpencodePlugins(spec)) {
      process.stderr.write(`[opencode] setup: ${cmd.label}\n`);
      const res = await runSetupCommand({
        hostBin: bin,
        containerBin: "opencode",
        args: cmd.args,
        home: setupHome,
        env,
        ...(Object.keys(secretEnv).length ? { secretEnv } : {}),
        ...(containerize ? { image: this.harnessImage! } : {}),
        timeoutMs: OPENCODE_SETUP_TIMEOUT_MS,
        redactions: setupSecrets.values,
        credentialFiles: [credentialFilePath("opencode", home)],
      });
      if (res.exitCode !== 0) {
        const why = res.timedOut ? " (timed out)" : "";
        throw new Error(
          `[opencode] setup failed (${cmd.label}): exit=${res.exitCode}${why}\n${res.stderr || res.stdout}`,
        );
      }
    }

    this.extProvenance = buildOpencodeProvenance({ configDir: home, spec, skills: skillProvenance });
  }

  async run(input: AdapterRunInput): Promise<AdapterRunResult> {
    void this.settings;
    const containerize = !!input.network?.containerize;
    // Defensive: normally a no-op (describe() already ran setup before the timed loop).
    await this.ensureSetup(containerize);

    const launchBin = containerize ? "opencode" : this.bin();
    const model = this.opts.model ?? (this.opts.env ?? process.env).METABENCH_OPENCODE_MODEL;
    const agent = this.opts.spec?.agent;
    const prompt = input.prompt;
    // OpenCode 2 headless: --standalone avoids the desktop service and --auto
    // approves permissions that the profile does not deny. The process cwd is
    // already the workspace (host workspaceDir, container -w /workspace); v2
    // dropped --dir.
    const args = [
      "run",
      "--standalone",
      "--auto",
      "--format", "json",
      ...(model ? ["-m", model] : []),
      ...(agent ? ["--agent", agent] : []),
      ...(this.opts.extraArgs ?? []),
      // `--` so a prompt beginning with `-` is treated as the positional message.
      "--", prompt,
    ];

    const transcriptPath = join(input.env.logDir, "transcript.json");
    const stderrPath = join(input.env.logDir, "opencode.stderr.log");
    await mkdir(dirname(transcriptPath), { recursive: true });

    const start = process.hrtime.bigint();

    // Always use the isolated config/data dirs (built in describe() for every run)
    // with the spec's config/skills/plugins — never the host ~/.config/opencode. In
    // containerize mode the home is mounted into the container and the XDG/config
    // env points at the mounted path; provider auth is forwarded via the launcher's docker env-file.
    // OpenCode's CLI calls its private server on a loopback port (official docs:
    // NO_PROXY=localhost,127.0.0.1). The egress proxy denies every port other
    // than 80/443, and an empty NO_PROXY sends that call through the proxy,
    // which answers 403 before any model request. The agent network is
    // internal, so skipping the proxy for loopback does not open egress.
    const loopbackNoProxy = "localhost,127.0.0.1,::1,0.0.0.0";
    const env: Record<string, string> = {
      FORCE_COLOR: "0",
      NO_COLOR: "1",
      OPENCODE_CONFIG_CONTENT: "",
      NO_PROXY: loopbackNoProxy,
      no_proxy: loopbackNoProxy,
    };
    const configMounts: ConfigMount[] = [];
    const secretEnv = collectAuthEnv(this.name, process.env, this.opts.authEnv);
    input.secrets.addMany(collectSecretValues(this.name, process.env, this.opts.authEnv));
    registerSensitiveConfigValues(input.secrets, this.opts.spec?.config);
    const runHome = this.opencodeHome
      ? await cloneCredentialHome(this.opencodeHome, "opencode", "opencode", input.secrets)
      : undefined;
    if (containerize) {
      if (runHome) {
        configMounts.push({ hostDir: runHome.path, containerDir: CONTAINER_OPENCODE_HOME });
        env.OPENCODE_CONFIG = `${CONTAINER_OPENCODE_HOME}/opencode.json`;
        env.XDG_CONFIG_HOME = `${CONTAINER_OPENCODE_HOME}/config`;
        env.XDG_DATA_HOME = `${CONTAINER_OPENCODE_HOME}/data`;
      }
    } else if (runHome) {
      env.OPENCODE_CONFIG = join(runHome.path, "opencode.json");
      env.XDG_CONFIG_HOME = join(runHome.path, "config");
      env.XDG_DATA_HOME = join(runHome.path, "data");
    }

    let sessionsPath: string | undefined;
    let sessionRows: unknown[] | undefined;
    const handle = await launchHarness({
      bin: launchBin,
      args,
      env,
      ...(Object.keys(secretEnv).length ? { secretEnv } : {}),
      workspaceDir: input.workspaceDir,
      network: toLaunchNetwork(input.network),
      ...(this.harnessImage ? { image: this.harnessImage } : {}),
      ...(configMounts.length ? { configMounts } : {}),
      ...(runHome
        ? {
            cleanup: async () => {
              try {
                sessionRows = await readOpencodeSessionRows(join(runHome.path, "data", "opencode", "opencode.db"));
                sessionsPath = await archiveHarnessSessions({
                  sources: [{
                    srcDir: join(runHome.path, "data", "opencode", "storage"),
                    boundRoot: runHome.path,
                    destSubdir: "storage",
                  }],
                  destRoot: join(input.env.logDir, "sessions"),
                  secrets: input.secrets,
                  credentialFile: credentialFilePath("opencode", runHome.path),
                });
              } finally {
                await runHome.cleanup();
              }
            },
          }
        : {}),
    });
    handle.stdin.end();

    // opencode --format json emits newline-delimited JSON events (including
    // multi-megabyte tool_use lines when reading images) or a JSON array.
    // Stream redacted stdout directly to transcript.json and parse JSONL lines
    // incrementally so the full raw transcript is never held in memory at once.
    const transcript = createWriteStream(transcriptPath, { flags: "w" });
    let transcriptError: unknown;
    const transcriptDone = pipeline(
      handle.stdout,
      createSecretRedactingTransform(input.secrets),
      transcript,
    ).catch((error: unknown) => {
      transcriptError = error;
    });

    const stdoutDecoder = new StringDecoder("utf8");
    const events: Record<string, unknown>[] = [];
    let lineBuffer = "";
    let arrayMode: boolean | undefined;
    let arrayBuffer = "";
    const ingestStdout = (text: string): void => {
      if (!text) return;
      if (arrayMode === undefined) {
        const trimmed = (lineBuffer + text).trimStart();
        if (!trimmed) {
          lineBuffer += text;
          return;
        }
        arrayMode = trimmed[0] === "[";
        if (arrayMode) {
          arrayBuffer = lineBuffer + text;
          lineBuffer = "";
          return;
        }
      }
      if (arrayMode) {
        arrayBuffer += text;
        return;
      }
      lineBuffer += text;
      let nl = lineBuffer.indexOf("\n");
      while (nl >= 0) {
        const line = lineBuffer.slice(0, nl);
        lineBuffer = lineBuffer.slice(nl + 1);
        const parsed = parseOpencodeEventLine(line);
        if (parsed) events.push(parsed);
        nl = lineBuffer.indexOf("\n");
      }
    };
    handle.stdout.on("data", (chunk: Buffer) => {
      ingestStdout(stdoutDecoder.write(chunk));
    });
    let stderrCaptured = "";
    handle.stderr.on("data", (chunk: Buffer) => {
      stderrCaptured += chunk.toString("utf8");
    });

    let launchExit;
    try {
      launchExit = await waitForLaunchExit(handle, input.env.agentTimeoutMs);
    } finally {
      await transcriptDone;
    }
    if (transcriptError) throw transcriptError;
    ingestStdout(stdoutDecoder.end());
    if (arrayMode) {
      events.push(...parseOpencodeEvents(arrayBuffer));
      arrayBuffer = "";
    } else if (lineBuffer.trim()) {
      const parsed = parseOpencodeEventLine(lineBuffer);
      if (parsed) events.push(parsed);
      lineBuffer = "";
    }

    const exitCode = launchExit.code;
    if (launchExit.spawnError) {
      stderrCaptured += `\nspawn error: ${launchExit.spawnError.message}\n`;
    }

    const wallClockSeconds = Number(process.hrtime.bigint() - start) / 1e9;

    if (stderrCaptured.length > 0) await appendFile(stderrPath, input.secrets.redact(stderrCaptured), "utf8");
    if (launchExit.timedOut) {
      await appendFile(
        stderrPath,
        `[opencode] agent timed out after ${Math.round((input.env.agentTimeoutMs ?? 0) / 1000)}s\n`,
        "utf8",
      );
    }

    const streamUsage = accumulateOpencodeUsage(events);
    const { usage, stored } = mergeOpencodeSessionUsage(streamUsage, summarizeOpencodeSessions(sessionRows));
    const finalMessageText = extractOpencodeText(events) || undefined;
    const isError = hasOpencodeError(events);
    const completionParse = finalMessageText
      ? parseCompletionFromText(finalMessageText)
      : { errors: ["agent produced no final message"] };
    // OpenCode 2.4 reports an execution that failed mid-run at exit even when the
    // session resumed and finished: when the last turn ended with `stop` and a
    // valid completion contract, grade the run as the finished run it was.
    const lateErrors = isError ? opencodeErrorsAfterFinalStop(events) : undefined;
    const finishedBeforeError =
      lateErrors !== undefined && parseCompletionFromText(lateErrors.finalTurnText).contract !== undefined;

    const exitReason: ExitReason = (() => {
      // Ran out of clock. Salvage the workspace as agent_error (never an infra
      // fault) so every harness is penalised identically for a timeout.
      if (launchExit.timedOut) return "agent_error";
      if (isError && !finishedBeforeError) return "agent_error";
      if (exitCode === null) return "crashed";
      if (exitCode !== 0 && !finishedBeforeError) return "agent_error";
      return "success";
    })();
    const ignoredErrors =
      finishedBeforeError && exitReason === "success" ? (lateErrors?.errors ?? []).map(describeOpencodeError) : [];
    if (ignoredErrors.length > 0) {
      await appendFile(
        stderrPath,
        input.secrets.redact(
          `[opencode] the final turn ended with stop and a valid contract; graded as finished despite ${ignoredErrors.length} error(s) OpenCode reported at exit: ${ignoredErrors.join("; ")}\n`,
        ),
        "utf8",
      );
    }

    let modelId = model;
    for (const e of events) {
      if (!modelId && typeof e.modelID === "string") modelId = e.modelID;
    }

    const result: AdapterRunResult = {
      exitReason,
      tokensIn: usage.tokensIn,
      tokensOut: usage.tokensOut,
      cacheReadTokens: usage.cacheReadTokens,
      cacheCreationTokens: usage.cacheCreationTokens,
      // opencode reports a dollar cost (summed across steps).
      costUsd: usage.costUsd,
      wallClockSeconds,
      rawTranscriptPath: transcriptPath,
      extra: {
        reasoning_output_tokens: usage.reasoningTokens,
        ...(stored
          ? {
              usage_source: "opencode-session-store",
              opencode_sessions: stored.sessions,
              subagent_sessions: stored.childSessions,
              subagent_cost_usd: stored.childCostUsd,
              stream_cost_usd: streamUsage.costUsd,
            }
          : {}),
      },
    };
    // A failed/truncated run may still emit partial step usage. Preserve those
    // counters, but completeness and raw-dollar availability are independent.
    if (!usage.costUsdAvailable || exitReason !== "success") result.costUsdAvailable = false;
    if (!usage.usageComplete || exitReason !== "success") result.usageComplete = false;
    if (sessionsPath) result.sessionsPath = sessionsPath;
    if (usage.models.length > 0) {
      result.models = usage.models.map((m) => ({
        modelId: m.modelId,
        tokensIn: m.tokensIn,
        tokensOut: m.tokensOut,
        cacheReadTokens: m.cacheReadTokens,
        cacheCreationTokens: m.cacheCreationTokens,
        ...(m.costUsd === undefined ? {} : { costUsd: m.costUsd }),
      }));
    }
    if (modelId) result.modelId = modelId;
    if (finalMessageText) result.finalMessage = finalMessageText;
    if (completionParse.contract) result.completion = completionParse.contract;
    if (completionParse.errors.length > 0) result.completionErrors = completionParse.errors;
    if (this.extProvenance) result.plugins = this.extProvenance;
    if (handle.containerImage) {
      result.extra = {
        ...(result.extra ?? {}),
        harness_image_ref: handle.containerImage.ref,
        harness_image_id: handle.containerImage.id,
      };
    }
    return input.secrets.redactValue(result);
  }

  async dispose(): Promise<void> {
    await this.homeSeed?.cleanup();
    this.homeSeed = undefined;
    this.opencodeHome = undefined;
    this.ocEnv = {};
    this.setupPromise = undefined;
    this.setupContainerized = undefined;
  }
}

async function hasOpencodeHomeAuth(home: string): Promise<boolean> {
  try {
    const parsed = JSON.parse(await readFile(join(home, "opencode.json"), "utf8")) as unknown;
    if (parsed && typeof parsed === "object" && "provider" in parsed) return true;
  } catch {
    /* fall through to known auth-file checks */
  }
  for (const file of ["auth.json", join("data", "opencode", "auth.json"), join("data", "auth.json")]) {
    try {
      const s = await stat(join(home, file));
      if (s.isFile()) return true;
    } catch {
      /* try the next known auth file */
    }
  }
  return false;
}
