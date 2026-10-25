import { createWriteStream } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { access, appendFile, cp, lstat, mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { HarnessPluginProvenance } from "../results/schema.js";
import {
  buildCodexProvenance,
  codexConfigArgs,
  codexEventMessage,
  codexLoginPlan,
  codexMcpEnvConfigArgs,
  codexMcpEnvironment,
  codexSetupPlan,
  codexSettings,
  isCodexMetadataFallback,
  planCodexSetup,
  planSkillInstalls,
  type CodexExtensionSpec,
} from "./codex-config.js";
import { parseCompletionFromText } from "./completion.js";
import { readCodexNativeUsage, type CodexNativeUsage } from "./codex-usage.js";
import { ensureComposedAgentImage, resolveHarnessCliVersion } from "./harness-images.js";
import { archiveHarnessSessions } from "./session-archive.js";
import { extensionContentSha256, marketplaceProvenance } from "./extension-provenance.js";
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
  type HarnessHomeLease,
  type HarnessHomeSeed,
} from "./harness-home.js";
import { registerSensitiveConfigValues } from "./secrets.js";
import { runSetupCommand, stageLocalMarketplaces } from "./setup-command.js";
import { requireEffort } from "./effort.js";
import { HARNESS_EFFORT_LEVELS, type HarnessExecutionSettings } from "../results/schema.js";
import { expandHome } from "../util/metabench-paths.js";

// Where the host-built CODEX_HOME (incl. seeded auth.json) is mounted in the
// agent container, and where the codex last-message lands (under the copied
// workspace, so Metabench can copy it back out).
const CONTAINER_CODEX_HOME = "/harness-codex-home";
const CONTAINER_LAST_MESSAGE = "/workspace/.codex-last-message.txt";

export interface CodexAdapterOptions {
  env?: NodeJS.ProcessEnv;
  model?: string;
  binPath?: string;
  extraArgs?: string[];
  // Overrides the harness name in results (e.g. "codex-foo") so a configured
  // variant is reported as a distinct harness.
  name?: string;
  // Plugins / MCP / skills / config installed into an isolated CODEX_HOME.
  extensions?: CodexExtensionSpec;
  authEnv?: string[];
}

// One-time setup (login + clone/install) timeout; override via env.
const CODEX_SETUP_TIMEOUT_MS = (() => {
  const v = Number(process.env.METABENCH_CODEX_SETUP_TIMEOUT_MS);
  return Number.isFinite(v) && v > 0 ? v : 300_000;
})();

interface CodexUsage {
  input_tokens?: number;
  cached_input_tokens?: number;
  output_tokens?: number;
  reasoning_output_tokens?: number;
}

function usageCount(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

export function normalizeCodexUsage(u: CodexUsage): {
  tokensIn?: number;
  tokensOut?: number;
  cacheReadTokens?: number;
  reasoningTokens?: number;
  totalInputTokens?: number;
} {
  const totalInputTokens = usageCount(u.input_tokens) ? u.input_tokens : undefined;
  const cacheReadTokens = usageCount(u.cached_input_tokens) ? u.cached_input_tokens : undefined;
  return {
    ...(totalInputTokens === undefined
      ? {}
      : { tokensIn: Math.max(0, totalInputTokens - (cacheReadTokens ?? 0)), totalInputTokens }),
    ...(usageCount(u.output_tokens) ? { tokensOut: u.output_tokens } : {}),
    ...(cacheReadTokens === undefined ? {} : { cacheReadTokens }),
    ...(usageCount(u.reasoning_output_tokens) ? { reasoningTokens: u.reasoning_output_tokens } : {}),
  };
}

export class CodexAdapter implements HarnessAdapter {
  readonly name: string;
  private version: string | undefined;
  private codexHome: string | undefined;
  private homeSeed: HarnessHomeSeed | undefined;
  private persistentAuth: PersistentCodexAuth | undefined;
  private authPersistenceError: Error | undefined;
  // True when isolated CODEX_HOME has auth.json (ChatGPT plan / file-backed login).
  // When true, OPENAI_API_KEY / CODEX_ACCESS_TOKEN are not forwarded so the CLI
  // cannot prefer API billing over the plan credentials in auth.json.
  private usingFileAuth = false;
  private extProvenance: HarnessPluginProvenance | undefined;
  private setupPromise: Promise<void> | undefined;
  private setupContainerized: boolean | undefined;
  // Linux harness image holding the `codex` CLI, built/resolved in describe() for
  // the containerized harness path; undefined only for trusted/manual host use.
  private harnessImage: DockerImageIdentity | undefined;

  constructor(private readonly opts: CodexAdapterOptions = {}) {
    codexConfigArgs(opts.extensions?.config);
    this.name = opts.name ?? "codex";
    void this.settings;
  }

  get settings(): HarnessExecutionSettings {
    const settings = codexSettings(this.opts.extensions?.config, this.opts.extraArgs);
    return { ...settings, effort: requireEffort(settings?.effort, HARNESS_EFFORT_LEVELS, this.name) };
  }

  // Captured in describe() (before the repeat loop), so it is available even on
  // repeats that fail with an infra error after the agent ran.
  get plugins(): HarnessPluginProvenance | undefined {
    return this.extProvenance;
  }

  private bin(): string {
    return this.opts.binPath ?? process.env.METABENCH_CODEX_BIN ?? "codex";
  }

  async describe(ctx?: DescribeContext): Promise<{ version: string }> {
    void this.settings;
    const containerize = !!ctx?.network && (ctx.network.mode !== "open" || !!ctx.network.sandbox);
    if (containerize && !this.harnessImage) {
      if (!ctx?.agentImage) {
        throw new Error(
          "[codex] containerized run requires the benchmark agent-stage image " +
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
    // without a `codex --version` probe container.
    if (!this.version) {
      this.version = resolveHarnessCliVersion(this.name, process.env);
    }
    // The orchestrator times adapter.run externally and calls describe() once
    // before the repeat loop, so the one-time setup — the isolated CODEX_HOME +
    // auth.json synthesis (every run) plus any extension installs — belongs here,
    // not in run().
    await this.ensureSetup(containerize);
    return { version: this.version };
  }

  private ensureSetup(containerize: boolean): Promise<void> {
    if (this.authPersistenceError) return Promise.reject(this.authPersistenceError);
    if (this.setupPromise && this.setupContainerized !== containerize) {
      return Promise.reject(new Error("[codex] setup execution mode changed after initialization"));
    }
    this.setupContainerized = containerize;
    if (!this.setupPromise) this.setupPromise = this.doSetup(containerize);
    return this.setupPromise;
  }

  private async doSetup(containerize: boolean): Promise<void> {
    // The codex harness always builds an isolated CODEX_HOME and installs only
    // the extensions the spec defines. Host state is excluded except for the
    // optional auth.json-only copy. See codexSetupPlan.
    const plan = codexSetupPlan(this.opts.extensions);
    if (plan.prepareHome) await this.prepareCodexHome(containerize);
    if (plan.installExtensions || codexSettings(this.opts.extensions?.config, this.opts.extraArgs)) {
      await this.installExtensions(this.opts.extensions ?? {}, containerize);
    }
  }

  // Build the isolated CODEX_HOME and seed auth.json from the standard host
  // login when present, else from explicit env auth via `codex login`. Only
  // auth.json is copied; host config stays isolated.
  private async prepareCodexHome(containerize: boolean): Promise<void> {
    const bin = this.bin();

    // Prefer file-backed login (ChatGPT plan / CODEX_HOME/~/.codex auth.json).
    // Explicit API/access tokens are only a fallback when no auth.json is
    // available — otherwise a shell-exported OPENAI_API_KEY would silently
    // override plan credentials via `codex login`.
    const operatorDir = process.env.METABENCH_CODEX_HOME;
    if (process.env.METABENCH_CODEX_PERSIST_AUTH === "1") {
      if (!operatorDir?.trim()) {
        throw new Error("[codex] METABENCH_CODEX_PERSIST_AUTH=1 requires an explicit METABENCH_CODEX_HOME");
      }
      this.persistentAuth = await validatePersistentCodexAuthHome(resolve(expandHome(operatorDir)));
    }
    const seed = await createHarnessHomeSeed("codex", {
      ...(operatorDir ? { sourceHome: operatorDir } : {}),
      copyAuth: true,
    });
    const codexHome = seed.path;
    try {
      if (this.persistentAuth) {
        const seeded = await readPrivateChatGPTAuth(credentialFilePath("codex", codexHome));
        if (createHash("sha256").update(seeded.content).digest("hex") !== this.persistentAuth.authFingerprint) {
          throw new Error("[codex] persistent ChatGPT session changed while seeding the run");
        }
      }
      const hasHomeAuth = await fileExists(join(codexHome, "auth.json"));
      const login = hasHomeAuth || this.persistentAuth ? null : codexLoginPlan(process.env);
      this.usingFileAuth = hasHomeAuth;
      if (hasHomeAuth) {
        process.stderr.write("[codex] setup: auth.json from file-backed login\n");
      } else if (login) {
        process.stderr.write(
          "[codex] setup: login (auth.json from env token; no file-backed login found)\n",
        );
      }
      if (!login && !hasHomeAuth) {
        throw new Error(
          "[codex] no Codex auth found. Log in with Codex (auth.json under CODEX_HOME/~/.codex), " +
            "provide METABENCH_CODEX_HOME containing auth.json, or set OPENAI_API_KEY / " +
            "CODEX_ACCESS_TOKEN as a fallback.",
        );
      }
      if (login) {
        if (containerize && !this.harnessImage) throw new Error("[codex] containerized setup requires a composed image");
        const home = { hostDir: codexHome, containerDir: CONTAINER_CODEX_HOME };
        const secretEnv = collectAuthEnv(this.name, process.env, this.opts.authEnv);
        const loginRes = await runSetupCommand({
          hostBin: bin,
          containerBin: "codex",
          args: login.args,
          home,
          env: { CODEX_HOME: containerize ? CONTAINER_CODEX_HOME : codexHome },
          secretEnv,
          ...(containerize ? { image: this.harnessImage! } : {}),
          input: login.token,
          timeoutMs: 60_000,
          credentialFiles: [credentialFilePath("codex", codexHome)],
        });
        if (loginRes.exitCode !== 0) {
          throw new Error(
            `[codex] login failed: exit=${loginRes.exitCode}\n${loginRes.stderr || loginRes.stdout}`,
          );
        }
      }
      this.homeSeed = seed;
      this.codexHome = codexHome;
    } catch (error) {
      await seed.cleanup();
      throw error;
    }
  }

  private async cleanupPersistentRunHome(runHome: HarnessHomeLease): Promise<void> {
    const errors: unknown[] = [];
    try {
      await persistCodexAuth(runHome.path, this.persistentAuth!, this.codexHome!);
    } catch (cause) {
      this.authPersistenceError = new Error("[codex] persistent ChatGPT auth writeback failed; stop the serial runner", { cause });
      process.stderr.write(`${this.authPersistenceError.message}\n`);
      errors.push(this.authPersistenceError);
    }
    try {
      await runHome.cleanup();
    } catch (error) {
      errors.push(error);
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, "Codex auth persistence and credential cleanup failed");
  }

  private async installExtensions(spec: CodexExtensionSpec, containerize: boolean): Promise<void> {
    const bin = this.bin();
    const codexHome = this.codexHome!;
    if (containerize && !this.harnessImage) throw new Error("[codex] containerized setup requires a composed image");
    const home = { hostDir: codexHome, containerDir: CONTAINER_CODEX_HOME };
    const env = { CODEX_HOME: containerize ? CONTAINER_CODEX_HOME : codexHome };
    // File-backed auth already lives in CODEX_HOME; do not re-forward API keys
    // during extension install (same preference as the timed run).
    const secretEnv = this.usingFileAuth
      ? {}
      : collectAuthEnv(this.name, process.env, this.opts.authEnv);

    // Skills are a filesystem drop: copy each SKILL.md dir into
    // <CODEX_HOME>/skills/<name>/. Done before installs so a bad source fails fast.
    const skillInstalls = planSkillInstalls(spec.skills ?? [], codexHome);
    const skillProvenance: HarnessPluginProvenance["skills"] = [];
    for (const sk of skillInstalls) {
      const src = resolve(sk.source);
      try {
        await stat(join(src, "SKILL.md"));
      } catch {
        throw new Error(`[codex] skill "${sk.name}" source has no SKILL.md`);
      }
      process.stderr.write(`[codex] setup: skill ${sk.name}\n`);
      await mkdir(dirname(sk.dest), { recursive: true });
      await cp(src, sk.dest, { recursive: true });
      skillProvenance.push({ name: sk.name, content_sha256: await extensionContentSha256(sk.dest) });
    }

    const setupSpec = containerize && spec.marketplaces?.length
      ? { ...spec, marketplaces: await stageLocalMarketplaces(spec.marketplaces, home) }
      : spec;
    const configuredMarketplaces = spec.marketplaces ?? [];
    const stagedMarketplaces = setupSpec.marketplaces ?? [];
    const marketplaceContentPaths = configuredMarketplaces.map((source, index) =>
      stagedMarketplaces[index] === source
        ? source
        : join(home.hostDir, ".metabench-setup", `marketplace-${index + 1}`),
    );
    const configuredMarketplaceProvenance = await marketplaceProvenance(
      configuredMarketplaces,
      marketplaceContentPaths,
    );
    const redactions = [
      ...(spec.marketplaces ?? []),
      ...(spec.mcpServers ?? []).flatMap((server) => server.url ? [server.url] : []),
    ];
    const run = (args: string[], timeoutMs: number) => runSetupCommand({
      hostBin: bin,
      containerBin: "codex",
      args,
      home,
      env,
      ...(Object.keys(secretEnv).length ? { secretEnv } : {}),
      ...(containerize ? { image: this.harnessImage! } : {}),
      timeoutMs,
      redactions,
      credentialFiles: [credentialFilePath("codex", codexHome)],
    });

    for (const cmd of planCodexSetup(setupSpec)) {
      process.stderr.write(`[codex] setup: ${cmd.label}\n`);
      const res = await run(cmd.args, CODEX_SETUP_TIMEOUT_MS);
      if (res.exitCode !== 0) {
        const why = res.timedOut ? " (timed out)" : "";
        throw new Error(
          `[codex] setup failed (${cmd.label}): exit=${res.exitCode}${why}\n${res.stderr || res.stdout}`,
        );
      }
    }

    // Best-effort provenance: install commands above already threw on failure,
    // so a flaky list shouldn't abort a paid run — warn so empty provenance is
    // never misread as "no plugins".
    const pluginList = await run(["plugin", "list", "--json"], 30_000);
    if (pluginList.exitCode !== 0) {
      process.stderr.write(
        `[codex] warning: \`plugin list --json\` exited ${pluginList.exitCode}; ` +
          `recorded plugin provenance may be incomplete\n`,
      );
    }
    this.extProvenance = buildCodexProvenance({
      configDir: codexHome,
      spec,
      pluginListJson: pluginList.stdout,
      skills: skillProvenance,
      extraArgs: this.opts.extraArgs,
      ...(configuredMarketplaces.length ? { marketplaces: configuredMarketplaceProvenance } : {}),
    });
  }

  async run(input: AdapterRunInput): Promise<AdapterRunResult> {
    void this.settings;
    const containerize = !!input.network?.containerize;
    // Defensive: normally a no-op (describe() already ran setup before the timed
    // loop), so this does not add setup time to the measured run.
    await this.ensureSetup(containerize);

    // In container mode run the image's `codex` (a host METABENCH_CODEX_BIN path
    // would not exist inside the container), cd to the copied /workspace, and
    // write the last message under the workspace so the host can read it back.
    const launchBin = containerize ? "codex" : this.bin();
    const model = this.opts.model ?? process.env.METABENCH_CODEX_MODEL;
    const workdirArg = containerize ? "/workspace" : input.workspaceDir;
    const lastMessageArg = containerize ? CONTAINER_LAST_MESSAGE : join(input.env.logDir, "codex-last-message.txt");
    const lastMessageHostPath = containerize
      ? join(input.workspaceDir, ".codex-last-message.txt")
      : lastMessageArg;
    const args = [
      "exec",
      "--json",
      "--color", "never",
      "--skip-git-repo-check",
      // In container mode the agent sees only its copied /workspace. Restricted network modes
      // add the egress gateway; open mode keeps default internet egress.
      "--dangerously-bypass-approvals-and-sandbox",
      "-C", workdirArg,
      "--output-last-message", lastMessageArg,
      ...(model ? ["-m", model] : []),
      ...codexConfigArgs(this.opts.extensions?.config),
      ...codexMcpEnvConfigArgs(this.opts.extensions),
      ...(this.opts.extraArgs ?? []),
    ];
    const prompt = input.prompt;

    const transcriptPath = join(input.env.logDir, "transcript.ndjson");
    const stderrPath = join(input.env.logDir, "codex.stderr.log");
    await mkdir(dirname(transcriptPath), { recursive: true });

    const start = process.hrtime.bigint();
    let tokensIn = 0;
    let tokensOut = 0;
    let cacheReadTokens = 0;
    let reasoningTokens = 0;
    let totalInputTokens = 0;
    let turnCompletedSeen = false;
    let mainThreadId: string | undefined;
    let nativeUsage: CodexNativeUsage | undefined;
    let nativeCaptureFailed = false;
    let sessionsPath: string | undefined;
    let modelId: string | undefined = model;
    let isError = false;
    let modelUnrecognized = false;

    // Always use the isolated home (built in describe() for every run) with the
    // spec's plugins/skills/mcp + seeded auth — never the host ~/.codex. In
    // containerize mode the home is mounted into the container. Only forward
    // API/access-token env when file-backed auth is absent; if both exist, the
    // plan auth.json must win over a shell OPENAI_API_KEY. Open (non-docker)
    // launches merge process.env, so blank those keys when using file auth.
    // Container launches only receive secrets via secretEnv / --env-file.
    const env: Record<string, string> = { FORCE_COLOR: "0", NO_COLOR: "1" };
    const configMounts: ConfigMount[] = [];
    const authEnv = this.usingFileAuth
      ? {}
      : collectAuthEnv(this.name, process.env, this.opts.authEnv);
    if (this.usingFileAuth) {
      env.OPENAI_API_KEY = "";
      env.CODEX_ACCESS_TOKEN = "";
    } else {
      input.secrets.addMany(collectSecretValues(this.name, process.env, this.opts.authEnv));
    }
    const mcpEnv = codexMcpEnvironment(this.opts.extensions, process.env);
    const secretEnv = { ...authEnv, ...mcpEnv };
    input.secrets.addMany(Object.values(mcpEnv), "Codex MCP environment value");
    registerSensitiveConfigValues(input.secrets, this.opts.extensions?.config);
    const runHome = this.codexHome
      ? await cloneCredentialHome(this.codexHome, "codex", "codex", input.secrets)
      : undefined;
    if (containerize) {
      if (runHome) {
        configMounts.push({ hostDir: runHome.path, containerDir: CONTAINER_CODEX_HOME });
        env.CODEX_HOME = CONTAINER_CODEX_HOME;
      }
    } else if (runHome) {
      env.CODEX_HOME = runHome.path;
    }

    const handle = await launchHarness({
      bin: launchBin,
      args,
      env,
      ...(Object.keys(secretEnv).length ? { secretEnv } : {}),
      workspaceDir: input.workspaceDir,
      network: toLaunchNetwork(input.network),
      ...(this.harnessImage ? { image: this.harnessImage } : {}),
      ...(configMounts.length ? { configMounts } : {}),
      ...(runHome ? { cleanup: async () => {
        try {
          try {
            // launchHarness completes cleanup before waitForLaunchExit resolves.
            // Native per-response counters must survive removal of CODEX_HOME,
            // especially when a deadline prevents the final stdout usage event.
            nativeUsage = await readCodexNativeUsage(runHome.path, { mainThreadId, defaultModel: model });
            await writeFile(join(input.env.logDir, "codex-usage.json"),
              JSON.stringify(input.secrets.redactValue(nativeUsage)) + "\n", { mode: 0o600 });
          } catch {
            nativeCaptureFailed = true;
          }
          sessionsPath = await archiveHarnessSessions({
            sources: [{
              srcDir: join(runHome.path, "sessions"),
              boundRoot: runHome.path,
            }],
            destRoot: join(input.env.logDir, "sessions"),
            secrets: input.secrets,
            credentialFile: credentialFilePath("codex", runHome.path),
          });
        } finally {
          if (this.persistentAuth) await this.cleanupPersistentRunHome(runHome);
          else await runHome.cleanup();
        }
      } } : {}),
    });

    handle.stdin.write(prompt);
    handle.stdin.end();

    const transcript = createWriteStream(transcriptPath, { flags: "a" });

    const warnModelUnrecognized = (): void => {
      if (modelUnrecognized) return;
      modelUnrecognized = true;
      process.stderr.write(
        `[codex] WARNING: model "${model ?? modelId ?? "<default>"}" is not recognized by this codex CLI ` +
          `(${this.version ?? "?"}) — it fell back to default metadata, which can make codex under-perform ` +
          `or spuriously decline large tasks. Pin a recognized model id (e.g. gpt-6-astra).\n`,
      );
    };

    const handleLine = (line: string): void => {
      if (line.length === 0) return;
      transcript.write(input.secrets.redact(line) + "\n");
      let event: unknown;
      try {
        event = JSON.parse(line);
      } catch {
        return;
      }
      if (!isRecord(event)) return;
      if (event.type === "thread.started" && typeof event.thread_id === "string") mainThreadId = event.thread_id;

      // Capture the model id if codex advertises it anywhere on the stream
      // (top-level or nested under common event containers). Pinning
      // METABENCH_CODEX_MODEL / --model is the reliable path; this is best-effort.
      if (!modelId) {
        const m = extractModelId(event);
        if (m) modelId = m;
      }

      if (event.type === "turn.completed" && isRecord(event.usage)) {
        const rawUsage = event.usage as CodexUsage;
        const totalInput = usageCount(rawUsage.input_tokens) ? rawUsage.input_tokens : undefined;
        const cachedInput = rawUsage.cached_input_tokens;
        const cacheInputValid =
          cachedInput === undefined ||
          (
            usageCount(cachedInput) &&
            totalInput !== undefined &&
            cachedInput <= totalInput
          );
        turnCompletedSeen =
          totalInput !== undefined &&
          usageCount(rawUsage.output_tokens) &&
          cacheInputValid;
        const usage = normalizeCodexUsage(rawUsage);
        // codex aggregates a whole `exec` (incl. internal tool/model steps) into
        // one turn.completed carrying cumulative totals. Its input_tokens is the
        // total input including cached reads, while Metabench reports/bills
        // tokens_in as non-cached input and cache_read_tokens separately.
        if (typeof usage.tokensIn === "number") tokensIn = usage.tokensIn;
        if (typeof usage.tokensOut === "number") tokensOut = usage.tokensOut;
        if (typeof usage.cacheReadTokens === "number") cacheReadTokens = usage.cacheReadTokens;
        if (typeof usage.reasoningTokens === "number") reasoningTokens = usage.reasoningTokens;
        if (typeof usage.totalInputTokens === "number") totalInputTokens = usage.totalInputTokens;
      }

      // A completed turn confirms that earlier reconnect errors recovered.
      if (event.type === "turn.completed") isError = false;
      else if (event.type === "error" || event.type === "turn.failed") isError = true;

      // An unrecognized model id makes codex fall back to default metadata, which
      // can make it under-perform or spuriously decline. The notice arrives as an
      // item.completed error on the JSON stream (item.message); stderr is also
      // scanned below in case a codex version logs it there instead.
      if (isCodexMetadataFallback(codexEventMessage(event))) warnModelUnrecognized();
    };

    let lineBuffer = "";
    handle.stdout.on("data", (chunk: Buffer) => {
      lineBuffer += chunk.toString("utf8");
      let nl = lineBuffer.indexOf("\n");
      while (nl >= 0) {
        const line = lineBuffer.slice(0, nl);
        lineBuffer = lineBuffer.slice(nl + 1);
        handleLine(line);
        nl = lineBuffer.indexOf("\n");
      }
    });

    let stderrCaptured = "";
    handle.stderr.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      stderrCaptured += text;
      // Hedge: some codex versions may log the metadata-fallback notice to stderr
      // rather than as a JSON stream event. warnModelUnrecognized is once-guarded.
      if (isCodexMetadataFallback(text)) warnModelUnrecognized();
    });

    const launchExit = await waitForLaunchExit(handle, input.env.agentTimeoutMs).catch(async (error) => {
      if (lineBuffer.trim()) handleLine(lineBuffer);
      await new Promise<void>((res) => transcript.end(res));
      throw error;
    });
    const exitCode = launchExit.code;
    if (launchExit.spawnError) {
      stderrCaptured += `\nspawn error: ${launchExit.spawnError.message}\n`;
    }

    if (lineBuffer.trim()) handleLine(lineBuffer);
    await new Promise<void>((res) => transcript.end(res));

    // The native main-thread counters and turn.completed are alternate views of
    // the same requests. Prefer native responses, add genuine descendant usage,
    // and retain a complete stdout main total if it dominates a partial native
    // capture. Incomparable counter vectors stay native and are marked partial;
    // mixing bucket maxima could invent a usage total from different sources.
    let useNativeMain = !!nativeUsage?.mainResponses;
    if (nativeUsage?.mainResponses && turnCompletedSeen) {
      const nativeMain = nativeUsage.main;
      const differs = nativeMain.tokensIn !== tokensIn || nativeMain.tokensOut !== tokensOut
        || nativeMain.cacheReadTokens !== cacheReadTokens;
      if (differs) {
        nativeUsage.issues.push("stdout_native_usage_mismatch");
        if (nativeMain.tokensIn <= tokensIn && nativeMain.tokensOut <= tokensOut
          && nativeMain.cacheReadTokens <= cacheReadTokens) useNativeMain = false;
      }
    }
    if (useNativeMain && nativeUsage) {
      tokensIn = nativeUsage.main.tokensIn;
      tokensOut = nativeUsage.main.tokensOut;
      cacheReadTokens = nativeUsage.main.cacheReadTokens;
      reasoningTokens = nativeUsage.main.reasoningTokens;
    }
    if (nativeUsage) {
      tokensIn += nativeUsage.children.tokensIn;
      tokensOut += nativeUsage.children.tokensOut;
      cacheReadTokens += nativeUsage.children.cacheReadTokens;
      reasoningTokens += nativeUsage.children.reasoningTokens;
      totalInputTokens = tokensIn + cacheReadTokens;
      if (nativeUsage.issues.length) {
        stderrCaptured += `\n[codex] native usage capture is partial: ${nativeUsage.issues.join(", ")}\n`;
      }
    }
    if (nativeCaptureFailed) stderrCaptured += "\n[codex] native usage capture or sidecar persistence failed\n";

    const wallClockSeconds = Number(process.hrtime.bigint() - start) / 1e9;

    if (stderrCaptured.length > 0) {
      await appendFile(stderrPath, input.secrets.redact(stderrCaptured), "utf8");
    }
    const timeoutError = launchExit.timedOut
      ? `[codex] agent timed out after ${Math.round((input.env.agentTimeoutMs ?? 0) / 1000)}s`
      : undefined;

    let finalMessageText: string | undefined;
    try {
      const m = (await readFile(lastMessageHostPath, "utf8")).trim();
      if (m.length > 0) finalMessageText = m;
    } catch {
      /* no last-message file (e.g. the run errored before producing one) */
    }

    const exitReason: ExitReason = (() => {
      if (launchExit.timedOut) return "agent_error";
      if (isError) return "agent_error";
      if (exitCode === null) return "crashed";
      if (exitCode !== 0) return "agent_error";
      return "success";
    })();

    const completionParse = finalMessageText
      ? parseCompletionFromText(finalMessageText)
      : { errors: ["agent produced no final message"] };
    if (timeoutError) completionParse.errors.unshift(timeoutError);

    const extra: Record<string, unknown> = { reasoning_output_tokens: reasoningTokens };
    if (totalInputTokens > 0) extra.codex_total_input_tokens = totalInputTokens;

    const result: AdapterRunResult = {
      exitReason,
      tokensIn,
      tokensOut,
      cacheReadTokens,
      cacheCreationTokens: 0,
      // Codex does not report a dollar cost; consumers use the token counts.
      // The zero is a canonical placeholder, not a reported price.
      costUsd: 0,
      costUsdAvailable: false,
      wallClockSeconds,
      rawTranscriptPath: transcriptPath,
      extra,
    };
    if (!turnCompletedSeen || launchExit.timedOut || nativeCaptureFailed || nativeUsage?.issues.length) result.usageComplete = false;
    if (nativeUsage?.responses.length) {
      if (useNativeMain) result.models = nativeUsage.models.map((usage) => ({ ...usage }));
      else {
        const children = new Map<string, NonNullable<AdapterRunResult["models"]>[number]>();
        for (const response of nativeUsage.responses) {
          if (response.threadId === nativeUsage.mainThreadId || !response.modelId) continue;
          const usage = children.get(response.modelId) ?? { modelId: response.modelId,
            tokensIn: 0, tokensOut: 0, cacheReadTokens: 0, cacheCreationTokens: 0 };
          usage.tokensIn += response.tokensIn;
          usage.tokensOut += response.tokensOut;
          usage.cacheReadTokens += response.cacheReadTokens;
          children.set(response.modelId, usage);
        }
        result.models = [...children.values()];
      }
      if (!useNativeMain && modelId) {
        const mainModel = result.models.find((usage) => usage.modelId === modelId);
        const usage = { modelId, tokensIn: tokensIn - nativeUsage.children.tokensIn,
          tokensOut: tokensOut - nativeUsage.children.tokensOut,
          cacheReadTokens: cacheReadTokens - nativeUsage.children.cacheReadTokens, cacheCreationTokens: 0 };
        if (mainModel) {
          mainModel.tokensIn += usage.tokensIn;
          mainModel.tokensOut += usage.tokensOut;
          mainModel.cacheReadTokens += usage.cacheReadTokens;
        } else result.models.push(usage);
      }
      result.models.sort((a, b) => a.modelId.localeCompare(b.modelId));
    }
    if (nativeUsage && !nativeCaptureFailed) {
      // Reflect run-level completeness in the safe sidecar as well: a timeout
      // can interrupt an in-flight response whose usage is not yet observable.
      nativeUsage.usageComplete = nativeUsage.usageComplete && result.usageComplete !== false;
      try {
        await writeFile(join(input.env.logDir, "codex-usage.json"),
          JSON.stringify(input.secrets.redactValue(nativeUsage)) + "\n", { mode: 0o600 });
      } catch { result.usageComplete = false; }
    }
    if (modelUnrecognized) result.extra = { ...result.extra, model_unrecognized: true };
    if (sessionsPath) result.sessionsPath = sessionsPath;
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
    this.codexHome = undefined;
    this.usingFileAuth = false;
    this.persistentAuth = undefined;
    this.authPersistenceError = undefined;
    this.setupPromise = undefined;
    this.setupContainerized = undefined;
  }
}

interface PersistentCodexAuth {
  home: string;
  authFingerprint: string;
  accountId?: string;
}

async function readPrivateChatGPTAuth(path: string): Promise<{ content: string; accountId?: string }> {
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink() || (info.mode & 0o777) !== 0o600
    || (typeof process.getuid === "function" && info.uid !== process.getuid())) {
    throw new Error("[codex] persistent auth.json must be an owned regular file with mode 0600");
  }
  const content = await readFile(path, "utf8");
  let auth: unknown;
  try {
    auth = JSON.parse(content);
  } catch {
    throw new Error("[codex] persistent auth.json must contain valid JSON");
  }
  if (!isRecord(auth) || auth.auth_mode !== "chatgpt" || auth.OPENAI_API_KEY != null
    || !isRecord(auth.tokens) || typeof auth.tokens.access_token !== "string" || !auth.tokens.access_token.trim()
    || typeof auth.tokens.refresh_token !== "string" || !auth.tokens.refresh_token.trim()) {
    throw new Error("[codex] auth persistence requires file-backed ChatGPT access and refresh tokens; API auth is not allowed");
  }
  const accountId = typeof auth.tokens.account_id === "string" && auth.tokens.account_id ? auth.tokens.account_id : undefined;
  return { content, ...(accountId ? { accountId } : {}) };
}

async function validatePersistentCodexAuthHome(home: string): Promise<PersistentCodexAuth> {
  const info = await lstat(home);
  if (!info.isDirectory() || info.isSymbolicLink() || (info.mode & 0o777) !== 0o700
    || (typeof process.getuid === "function" && info.uid !== process.getuid())) {
    throw new Error("[codex] persistent METABENCH_CODEX_HOME must be an owned directory with mode 0700");
  }
  const auth = await readPrivateChatGPTAuth(credentialFilePath("codex", home));
  return { home, authFingerprint: createHash("sha256").update(auth.content).digest("hex"), ...(auth.accountId ? { accountId: auth.accountId } : {}) };
}

async function writeAuthAtomically(home: string, content: string): Promise<void> {
  const temporary = join(home, `.auth.json.metabench-${randomUUID()}`);
  try {
    const file = await open(temporary, "wx", 0o600);
    try {
      await file.writeFile(content, "utf8");
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, credentialFilePath("codex", home));
  } finally {
    await rm(temporary, { force: true });
  }
}

async function persistCodexAuth(runHome: string, destination: PersistentCodexAuth, seedHome: string): Promise<void> {
  // Recheck the destination before replacing anything. A serial runner owns one
  // explicit session; another account or an API login must never overwrite it.
  const current = await validatePersistentCodexAuthHome(destination.home);
  const refreshed = await readPrivateChatGPTAuth(credentialFilePath("codex", runHome));
  if (current.authFingerprint !== destination.authFingerprint) {
    throw new Error("[codex] persistent ChatGPT session changed outside this serial runner");
  }
  if (current.accountId !== destination.accountId || refreshed.accountId !== destination.accountId) {
    throw new Error("[codex] persistent ChatGPT account changed during the run");
  }
  await writeAuthAtomically(destination.home, refreshed.content);
  // Subsequent repeats clone this seed; settings and CLI history stay isolated.
  await writeAuthAtomically(seedHome, refreshed.content);
  destination.authFingerprint = createHash("sha256").update(refreshed.content).digest("hex");
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

// Best-effort model-id extraction from a codex JSON event: top-level `model`, or
// a `model` string nested one level under a common container key.
function extractModelId(event: Record<string, unknown>): string | undefined {
  if (typeof event.model === "string") return event.model;
  for (const k of ["msg", "turn", "session", "thread", "item", "info"]) {
    const v = event[k];
    if (isRecord(v) && typeof v.model === "string") return v.model;
  }
  return undefined;
}
