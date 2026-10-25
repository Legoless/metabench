import { createWriteStream } from "node:fs";
import { appendFile, cp, mkdir, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { HarnessExecutionSettings, HarnessPluginProvenance } from "../results/schema.js";
import {
  buildPluginProvenance,
  claudeMcpEnvReferences,
  hasExplicitAuth,
  hasPluginWork,
  planPluginSetup,
  planSkillInstalls,
  type ClaudeCodePluginSpec,
} from "./claude-code-plugins.js";
import { parseCompletionFromText } from "./completion.js";
import { readCliOption, requireEffort } from "./effort.js";
import { ensureComposedAgentImage, resolveHarnessCliVersion } from "./harness-images.js";
import { extensionContentSha256, marketplaceProvenance } from "./extension-provenance.js";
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
  AdapterModelUsage,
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
import { runSetupCommand, stageLocalMarketplaces } from "./setup-command.js";

// Where the host-built CLAUDE_CONFIG_DIR is mounted inside the agent container.
const CONTAINER_CLAUDE_CONFIG_DIR = "/harness-config";
// Native Claude Code levels; ultracode is a workflow toggle at xhigh effort.
// https://code.claude.com/docs/en/model-config
const CLAUDE_EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;

export interface ClaudeCodeAdapterOptions {
  model?: string;
  binPath?: string;
  extraArgs?: string[];
  env?: NodeJS.ProcessEnv;
  // Reusable operator-managed CLAUDE_CONFIG_DIR.
  configDir?: string;
  // Overrides the harness name in results (e.g. "claude-code-omc"), so a
  // plugin-augmented harness is reported as a distinct harness.
  name?: string;
  // When set, plugins/MCP servers are installed into an isolated CLAUDE_CONFIG_DIR
  // before the run (see ensureSetup) and loaded for every repeat.
  plugins?: ClaudeCodePluginSpec;
  // Additional environment variables forwarded without placing their values in argv.
  authEnv?: string[];
}

// Per-stage timeout for the one-time plugin install (clone + npm/npx fetch can
// be slow). Override via METABENCH_CLAUDE_PLUGIN_SETUP_TIMEOUT_MS.
const PLUGIN_SETUP_TIMEOUT_MS = (() => {
  const v = Number(process.env.METABENCH_CLAUDE_PLUGIN_SETUP_TIMEOUT_MS);
  return Number.isFinite(v) && v > 0 ? v : 300_000;
})();

interface UsageBlock {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}

function usageCount(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function optionalUsageCountValid(usage: Record<string, unknown>, key: string): boolean {
  return !Object.prototype.hasOwnProperty.call(usage, key) || usageCount(usage[key]);
}

// Parse the result event's per-model usage map ({"claude-…": {inputTokens, …,
// costUSD}}) into the adapter breakdown. Tolerates snake_case field names; any
// non-record entry is skipped. Returns [] when the CLI predates modelUsage.
export function parseClaudeModelUsage(v: unknown): AdapterModelUsage[] {
  if (!isRecord(v)) return [];
  const out: AdapterModelUsage[] = [];
  for (const [modelId, entry] of Object.entries(v)) {
    if (!isRecord(entry) || !modelId) continue;
    const num = (...keys: string[]): number => {
      for (const k of keys) {
        const n = entry[k];
        if (usageCount(n)) return n;
      }
      return 0;
    };
    const usage: AdapterModelUsage = {
      modelId,
      tokensIn: num("inputTokens", "input_tokens"),
      tokensOut: num("outputTokens", "output_tokens"),
      cacheReadTokens: num("cacheReadInputTokens", "cache_read_input_tokens"),
      cacheCreationTokens: num("cacheCreationInputTokens", "cache_creation_input_tokens"),
    };
    const cost = entry.costUSD ?? entry.cost_usd;
    if (usageCount(cost)) usage.costUsd = cost;
    out.push(usage);
  }
  return out;
}

export function claudeRunEnvironment(): Record<string, string> {
  return {
    FORCE_COLOR: "0",
    NO_COLOR: "1",
    // A benchmark pinned to one primary model must never silently become a
    // different-model run when Claude Code's safety fallback is triggered.
    CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK: "1",
    // Print mode otherwise kills background agents 600s after the main turn
    // ends, so the agent never integrates their work. The run's own agent time
    // limit still bounds the wait.
    CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: "0",
  };
}

export function isClaudeRefusalFallbackEvent(v: unknown): boolean {
  return isRecord(v) && v.type === "system" && v.subtype === "model_refusal_fallback";
}

// A provider policy block. Because runs set CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK,
// the variant that actually fires is `model_refusal_no_fallback` — matching only
// the fallback subtype above let every real refusal through as a coding failure.
export function isClaudeRefusalEvent(v: unknown): boolean {
  return (
    isRecord(v) &&
    v.type === "system" &&
    (v.subtype === "model_refusal_fallback" || v.subtype === "model_refusal_no_fallback")
  );
}

export class ClaudeCodeAdapter implements HarnessAdapter {
  readonly name: string;
  private version: string | undefined;
  // Isolated config dir the plugins were installed into (set by prepareConfigDir).
  private pluginConfigDir: string | undefined;
  private configSeed: HarnessHomeSeed | undefined;
  private pluginProvenance: HarnessPluginProvenance | undefined;
  // Memoizes the one-time install so describe()/run() can both trigger it safely.
  private setupPromise: Promise<void> | undefined;
  private setupContainerized: boolean | undefined;
  // Linux harness image holding the `claude` CLI, built/resolved in describe()
  // for the containerized harness path; undefined only for trusted/manual host use.
  private harnessImage: DockerImageIdentity | undefined;

  constructor(private readonly opts: ClaudeCodeAdapterOptions = {}) {
    this.name = opts.name ?? "claude-code";
    void this.settings;
  }

  get settings(): HarnessExecutionSettings {
    if (this.opts.extraArgs?.some((arg) => /^(?:--settings|--setting-sources)(?:=|$)/.test(arg))) {
      throw new Error(`[${this.name}] effort cannot be resolved with settings overrides`);
    }
    // Claude Code 2.1.287 uses the last value of a repeated effort flag.
    const cliEffort = readCliOption(this.opts.extraArgs, "--effort", this.name, true, [...CLAUDE_EFFORT_LEVELS, "ultracode"]);
    const ultracode = cliEffort === "ultracode";
    const configuredEffort = requireEffort(ultracode ? "xhigh" : cliEffort, CLAUDE_EFFORT_LEVELS, this.name);
    const sourceEnv = this.sourceEnv();
    if (sourceEnv.MAX_THINKING_TOKENS?.trim() || sourceEnv.CLAUDE_CODE_DISABLE_ADAPTIVE_THINKING?.trim()) {
      throw new Error(`[${this.name}] effort cannot be resolved with thinking overrides`);
    }
    const effort = sourceEnv.CLAUDE_CODE_EFFORT_LEVEL === undefined
      ? configuredEffort
      : requireEffort(sourceEnv.CLAUDE_CODE_EFFORT_LEVEL.trim(), CLAUDE_EFFORT_LEVELS, this.name);
    return { effort, ...(ultracode ? { ultracode: true } : {}) };
  }

  // Captured in describe() (before the repeat loop), so it is available even on
  // repeats that fail with an infra error after the agent ran.
  get plugins(): HarnessPluginProvenance | undefined {
    return this.pluginProvenance;
  }

  private sourceEnv(): NodeJS.ProcessEnv {
    return this.opts.env ?? process.env;
  }

  private bin(): string {
    return this.opts.binPath ?? this.sourceEnv().METABENCH_CLAUDE_BIN ?? "claude";
  }

  async describe(ctx?: DescribeContext): Promise<{ version: string }> {
    void this.settings;
    const containerize = !!ctx?.network && (ctx.network.mode !== "open" || !!ctx.network.sandbox);
    // Compose the agent image first — the benchmark's agent-stage image with the
    // Linux `claude` CLI layered on (the host has no Linux `claude` to probe in
    // containerize mode). Done here, outside the timed loop.
    if (containerize && !this.harnessImage) {
      if (!ctx?.agentImage) {
        throw new Error(
          "[claude-code] containerized run requires the benchmark agent-stage image " +
            "(DescribeContext.agentImage) to compose the agent image",
        );
      }
      this.harnessImage = await ensureComposedAgentImage(
        this.name,
        ctx.agentImage,
        this.sourceEnv(),
        ctx.benchmarkSlug ?? "",
      );
    }
    // The CLI version is locked (baked into the composed image), so it is known
    // without a `claude --version` probe container.
    if (!this.version) {
      this.version = resolveHarnessCliVersion(this.name, this.sourceEnv());
    }
    // The orchestrator times adapter.run externally and calls describe() once
    // before the repeat loop — so the slow plugin install (and, in containerize
    // mode, the config-dir synthesis) belongs here, not in run().
    await this.ensureSetup(containerize);
    return { version: this.version };
  }

  // Build the isolated CLAUDE_CONFIG_DIR (idempotent / memoized). Runs when
  // plugins are configured OR the run is containerize (the agent container has no
  // host ~/.claude, so even the bare harness needs a synthesized config dir).
  // Throws on any setup failure — that aborts the run before any repeat (a
  // harness/config error, not an agent one).
  private ensureSetup(containerize: boolean): Promise<void> {
    if (this.setupPromise && this.setupContainerized !== containerize) {
      return Promise.reject(new Error("[claude-code] setup execution mode changed after initialization"));
    }
    this.setupContainerized = containerize;
    if (!this.setupPromise) this.setupPromise = this.doSetup(containerize);
    return this.setupPromise;
  }

  private async doSetup(containerize: boolean): Promise<void> {
    await this.prepareConfigDir(containerize);
    if (hasPluginWork(this.opts.plugins)) {
      await this.installExtensions(this.opts.plugins!, containerize);
    }
  }

  // Synthesize the isolated config dir + onboarding marker. Explicit env auth
  // wins; otherwise copy only the standard credential file from the host login.
  private async prepareConfigDir(containerize: boolean): Promise<void> {
    const operatorDir = this.opts.configDir ?? this.sourceEnv().METABENCH_CLAUDE_CONFIG_DIR;
    const explicitAuth = hasExplicitAuth(this.sourceEnv(), this.opts.authEnv);
    const seed = await createHarnessHomeSeed("claude-code", {
      ...(operatorDir ? { sourceHome: operatorDir } : {}),
      env: this.sourceEnv(),
      copyAuth: !explicitAuth,
    });
    const configDir = seed.path;
    try {
      if (seed.copiedAuth) process.stderr.write("[claude-code] setup: credentials from file-backed login\n");
      const hasConfigAuth = await hasClaudeConfigAuth(configDir);
      if ((containerize || hasPluginWork(this.opts.plugins)) && !explicitAuth && !hasConfigAuth) {
        throw new Error(
          "[claude-code] no Claude auth found. Use a standard file-backed Claude login, set " +
            "ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN, or CLAUDE_CODE_OAUTH_TOKEN, provide " +
            "METABENCH_CLAUDE_CONFIG_DIR, or declare CLAUDE_CODE_USE_BEDROCK/VERTEX with its " +
            "credentials in a harness profile's authEnv. On macOS a Keychain-only login is read directly; if that " +
            "failed, the Keychain item is missing or its approval prompt was declined.",
        );
      }
      this.configSeed = seed;
      this.pluginConfigDir = configDir;

      // Mark onboarding complete so headless `claude -p` never falls into the
      // first-run wizard against this fresh, Metabench-owned seed.
      const onboardingMarker = join(configDir, ".claude.json");
      try {
        await stat(onboardingMarker);
      } catch {
        await writeFile(onboardingMarker, JSON.stringify({ hasCompletedOnboarding: true }) + "\n", "utf8");
      }
    } catch (error) {
      await seed.cleanup();
      throw error;
    }
  }

  // Install configured extensions into the owned seed. Normal benchmark setup
  // runs inside the composed image; only explicit non-container callers use the
  // minimal host fallback. Local skills remain a direct filesystem copy.
  private async installExtensions(spec: ClaudeCodePluginSpec, containerize: boolean): Promise<void> {
    const bin = this.bin();
    const configDir = this.pluginConfigDir!;
    if (containerize && !this.harnessImage) throw new Error("[claude-code] containerized setup requires a composed image");
    const home = { hostDir: configDir, containerDir: CONTAINER_CLAUDE_CONFIG_DIR };
    const env = {
      CLAUDE_CONFIG_DIR: containerize ? CONTAINER_CLAUDE_CONFIG_DIR : configDir,
    };
    const secretEnv = collectAuthEnv(
      this.name,
      this.sourceEnv(),
      [...(this.opts.authEnv ?? []), ...claudeMcpEnvReferences(spec)],
    );

    // Skills are a filesystem drop (no install command): copy each SKILL.md dir
    // into <configDir>/skills/<name>, where personal-scope skills auto-load and
    // resolve as /<name> on the next `claude -p` session. Done first so a bad
    // source fails fast before the slower network installs.
    const skillInstalls = planSkillInstalls(spec.skills ?? [], configDir);
    const skillProvenance: HarnessPluginProvenance["skills"] = [];
    for (const sk of skillInstalls) {
      const src = resolve(sk.source);
      try {
        await stat(join(src, "SKILL.md"));
      } catch {
        throw new Error(`[claude-code] skill "${sk.name}" source has no SKILL.md`);
      }
      process.stderr.write(`[claude-code] plugin setup: skill ${sk.name}\n`);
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
      containerBin: "claude",
      args,
      home,
      env,
      ...(Object.keys(secretEnv).length ? { secretEnv } : {}),
      ...(containerize ? { image: this.harnessImage! } : {}),
      timeoutMs,
      redactions,
      credentialFiles: [credentialFilePath("claude-code", configDir)],
    });

    for (const cmd of planPluginSetup(setupSpec)) {
      process.stderr.write(`[claude-code] plugin setup: ${cmd.label}\n`);
      const res = await run(cmd.args, PLUGIN_SETUP_TIMEOUT_MS);
      if (res.exitCode !== 0) {
        const why = res.timedOut ? " (timed out)" : "";
        throw new Error(
          `[claude-code] plugin setup failed (${cmd.label}): exit=${res.exitCode}${why}\n${res.stderr || res.stdout}`,
        );
      }
    }

    // Provenance is best-effort: the install above already succeeded (those
    // commands throw on failure), so a flaky list shouldn't abort a paid run —
    // but warn loudly so an empty provenance block is never read as "no plugins".
    const pluginList = await run(["plugin", "list", "--json"], 30_000);
    const marketplaceList = await run(["plugin", "marketplace", "list", "--json"], 30_000);
    for (const [label, res] of [
      ["plugin list", pluginList],
      ["marketplace list", marketplaceList],
    ] as const) {
      if (res.exitCode !== 0) {
        process.stderr.write(
          `[claude-code] warning: \`${label} --json\` exited ${res.exitCode}${res.timedOut ? " (timed out)" : ""}; ` +
            `recorded plugin provenance may be incomplete\n`,
        );
      }
    }
    this.pluginProvenance = buildPluginProvenance({
      configDir,
      pluginListJson: pluginList.stdout,
      marketplaceListJson: marketplaceList.stdout,
      mcpServerNames: (spec.mcpServers ?? []).map((s) => s.name),
      skills: skillProvenance,
      ...(configuredMarketplaces.length ? { marketplaces: configuredMarketplaceProvenance } : {}),
    });
  }

  async run(input: AdapterRunInput): Promise<AdapterRunResult> {
    const settings = this.settings;
    const containerize = !!input.network?.containerize;
    // Defensive: normally a no-op here because describe() already ran setup
    // (and the orchestrator always calls describe() first), so this does not add
    // install time to the measured run.
    await this.ensureSetup(containerize);

    // In container mode run the image's `claude`: a host METABENCH_CLAUDE_BIN
    // path would not exist inside the container.
    const bin = containerize ? "claude" : this.bin();
    const model = this.opts.model ?? this.sourceEnv().METABENCH_CLAUDE_MODEL;
    const args = [
      "-p",
      "--output-format", "stream-json",
      "--verbose",
      "--dangerously-skip-permissions",
      ...(model ? ["--model", model] : []),
      ...(this.opts.extraArgs ?? []),
    ];
    const prompt = input.prompt;

    const transcriptPath = join(input.env.logDir, "transcript.ndjson");
    const stderrPath = join(input.env.logDir, "claude-code.stderr.log");
    await mkdir(dirname(transcriptPath), { recursive: true });

    const start = process.hrtime.bigint();
    let tokensIn = 0;
    let tokensOut = 0;
    let cacheReadTokens = 0;
    let cacheCreationTokens = 0;
    let costUsd = 0;
    // Per-model breakdown, ONLY from the result event's authoritative modelUsage
    // map. Reconstructing it from per-assistant events multi-counts repeated
    // usage blocks (stream-json can emit one event per content block), and a
    // wrong breakdown would poison the derived comparable cost — consumers
    // prefer models[] over the corrected flat totals. Absent modelUsage,
    // consumers fall back to the flat totals + modelId.
    let resultModelUsage: AdapterModelUsage[] | undefined;
    let modelId: string | undefined;
    let terminalReason: string | undefined;
    let isError = false;
    let refusalFallbackDetected = false;
    let refusalDetected = false;
    let finalMessageText: string | undefined;
    // True once the terminal `result` event (authoritative usage + dollar total)
    // is observed; a stream that dies before it leaves only partial capture.
    let resultEventSeen = false;
    let resultUsageSeen = false;
    let resultCostSeen = false;
    let sessionsPath: string | undefined;

    // Point claude at the isolated config dir holding the installed plugins
    // (user-scope installs load automatically); absent for bare unaugmented runs.
    // In containerize mode the config dir is mounted into the agent container and
    // auth is forwarded via the launcher's docker env-file (the container has no host login).
    const env: Record<string, string> = {
      ...claudeRunEnvironment(),
      CLAUDE_CODE_EFFORT_LEVEL: settings.effort,
      MAX_THINKING_TOKENS: "",
      CLAUDE_CODE_DISABLE_ADAPTIVE_THINKING: "",
    };
    const configMounts: ConfigMount[] = [];
    const envReferences = [...(this.opts.authEnv ?? []), ...claudeMcpEnvReferences(this.opts.plugins)];
    const secretEnv = collectAuthEnv(this.name, this.sourceEnv(), envReferences);
    input.secrets.addMany(collectSecretValues(this.name, this.sourceEnv(), envReferences));
    const runHome = this.pluginConfigDir
      ? await cloneCredentialHome(this.pluginConfigDir, "claude", "claude-code", input.secrets)
      : undefined;
    if (containerize) {
      if (runHome) {
        configMounts.push({ hostDir: runHome.path, containerDir: CONTAINER_CLAUDE_CONFIG_DIR });
        env.CLAUDE_CONFIG_DIR = CONTAINER_CLAUDE_CONFIG_DIR;
      }
    } else if (runHome) {
      env.CLAUDE_CONFIG_DIR = runHome.path;
    }

    const handle = await launchHarness({
      bin,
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
                sessionsPath = await archiveHarnessSessions({
                  sources: [{
                    srcDir: join(runHome.path, "projects"),
                    boundRoot: runHome.path,
                    destSubdir: "projects",
                  }],
                  destRoot: join(input.env.logDir, "sessions"),
                  secrets: input.secrets,
                  credentialFile: credentialFilePath("claude-code", runHome.path),
                });
              } finally {
                await runHome.cleanup();
              }
            },
          }
        : {}),
    });

    handle.stdin.write(prompt);
    handle.stdin.end();

    const transcript = createWriteStream(transcriptPath, { flags: "a" });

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

      if (isClaudeRefusalEvent(event)) {
        refusalDetected = true;
        if (isClaudeRefusalFallbackEvent(event)) refusalFallbackDetected = true;
        isError = true;
        terminalReason = String(event.subtype);
        handle.kill("SIGTERM");
        return;
      }

      if (event.type === "system" && event.subtype === "init") {
        const m = event.model;
        if (typeof m === "string") modelId = m;
      }

      if (event.type === "assistant" && isRecord(event.message)) {
        const usage = event.message.usage;
        if (isRecord(usage)) {
          const u = usage as UsageBlock;
          if (usageCount(u.input_tokens)) tokensIn = Math.max(tokensIn, u.input_tokens);
          if (usageCount(u.output_tokens)) tokensOut += u.output_tokens;
          if (usageCount(u.cache_read_input_tokens)) {
            cacheReadTokens = Math.max(cacheReadTokens, u.cache_read_input_tokens);
          }
          if (usageCount(u.cache_creation_input_tokens)) {
            cacheCreationTokens = Math.max(cacheCreationTokens, u.cache_creation_input_tokens);
          }
        }
      }

      if (event.type === "result") {
        resultEventSeen = true;
        if (usageCount(event.total_cost_usd)) {
          costUsd = event.total_cost_usd;
          resultCostSeen = true;
        }
        if (typeof event.result === "string") finalMessageText = event.result;
        const usage = event.usage;
        if (isRecord(usage)) {
          resultUsageSeen =
            usageCount(usage.input_tokens) &&
            usageCount(usage.output_tokens) &&
            optionalUsageCountValid(usage, "cache_read_input_tokens") &&
            optionalUsageCountValid(usage, "cache_creation_input_tokens");
          if (usageCount(usage.input_tokens)) tokensIn = usage.input_tokens;
          if (usageCount(usage.output_tokens)) tokensOut = usage.output_tokens;
          if (usageCount(usage.cache_read_input_tokens)) cacheReadTokens = usage.cache_read_input_tokens;
          if (usageCount(usage.cache_creation_input_tokens)) {
            cacheCreationTokens = usage.cache_creation_input_tokens;
          }
        }
        const mu = parseClaudeModelUsage(event.modelUsage);
        if (mu.length > 0) resultModelUsage = mu;
        if (typeof event.terminal_reason === "string") terminalReason = event.terminal_reason;
        if (event.is_error === true || event.subtype === "error") isError = true;
      }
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
      stderrCaptured += chunk.toString("utf8");
    });

    const launchExit = await waitForLaunchExit(handle, input.env.agentTimeoutMs);
    const exitCode = launchExit.code;
    if (launchExit.spawnError) {
      stderrCaptured += `\nspawn error: ${launchExit.spawnError.message}\n`;
    }

    if (lineBuffer.trim()) handleLine(lineBuffer);
    await new Promise<void>((res) => transcript.end(res));

    const wallClockSeconds = Number(process.hrtime.bigint() - start) / 1e9;

    if (stderrCaptured.length > 0) {
      await appendFile(stderrPath, input.secrets.redact(stderrCaptured), "utf8");
    }
    if (launchExit.timedOut) {
      await appendFile(
        stderrPath,
        `[claude-code] agent timed out after ${Math.round((input.env.agentTimeoutMs ?? 0) / 1000)}s\n`,
        "utf8",
      );
    }

    const exitReason: ExitReason = (() => {
      // A provider policy block is not a coding outcome; it gets its own reason
      // so aggregation can exclude it instead of averaging in a zero.
      if (refusalDetected) return "model_refusal";
      if (launchExit.timedOut) return "agent_error";
      if (isError) return "agent_error";
      if (exitCode === null) return "crashed";
      if (exitCode !== 0 && terminalReason !== "completed") return "agent_error";
      return "success";
    })();

    const completionParse = finalMessageText
      ? parseCompletionFromText(finalMessageText)
      : { errors: ["agent produced no final message"] };
    if (refusalFallbackDetected) {
      completionParse.errors.unshift(
        "Claude Code attempted a primary-model fallback; mixed-model benchmark runs are rejected",
      );
    } else if (refusalDetected) {
      completionParse.errors.unshift(
        "the provider refused the request on policy grounds; the agent never ran",
      );
    }

    const result: AdapterRunResult = {
      exitReason,
      tokensIn,
      tokensOut,
      cacheReadTokens,
      cacheCreationTokens,
      costUsd,
      wallClockSeconds,
      rawTranscriptPath: transcriptPath,
    };
    // The result event carries the authoritative usage + dollar total. When the
    // process exits before it arrives (crash, truncated stream, CLI error), any
    // partial token counts stay as captured but the zero dollar total is an
    // unknown, not a free run (mirrors grok's usage_is_incomplete handling).
    if (!resultCostSeen) result.costUsdAvailable = false;
    if (!resultEventSeen || !resultUsageSeen) result.usageComplete = false;
    if (sessionsPath) result.sessionsPath = sessionsPath;
    if (resultModelUsage && resultModelUsage.length > 0) result.models = resultModelUsage;
    if (modelId) result.modelId = modelId;
    if (finalMessageText) result.finalMessage = finalMessageText;
    if (completionParse.contract) result.completion = completionParse.contract;
    if (completionParse.errors.length > 0) result.completionErrors = completionParse.errors;
    if (this.pluginProvenance) result.plugins = this.pluginProvenance;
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
    await this.configSeed?.cleanup();
    this.configSeed = undefined;
    this.pluginConfigDir = undefined;
    this.setupPromise = undefined;
    this.setupContainerized = undefined;
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

async function hasClaudeConfigAuth(configDir: string): Promise<boolean> {
  for (const file of [".credentials.json", "credentials.json", "auth.json"]) {
    try {
      const s = await stat(join(configDir, file));
      if (s.isFile()) return true;
    } catch {
      /* try the next known auth file */
    }
  }
  return false;
}
