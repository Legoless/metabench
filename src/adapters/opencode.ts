import { rmSync } from "node:fs";
import { access, appendFile, cp, mkdtemp, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { HarnessPluginProvenance } from "../results/schema.js";
import { exec } from "../util/exec.js";
import { parseCompletionFromText } from "./completion.js";
import {
  accumulateOpencodeUsage,
  buildOpencodeProvenance,
  extractOpencodeText,
  hasOpencodeAuth,
  hasOpencodeError,
  opencodeSetupPlan,
  OPENCODE_PROVIDER_ENV,
  parseOpencodeEvents,
  planOpencodePlugins,
  planSkillInstalls,
  type OpencodeSpec,
} from "./opencode-config.js";
import { ensureComposedAgentImage, resolveHarnessCliVersion } from "./harness-images.js";
import { collectAuthEnv, launchHarness, toLaunchNetwork, type ConfigMount } from "./launch.js";
import { copyProfileTemplateToTemp } from "./user-harness.js";
import type {
  AdapterRunInput,
  AdapterRunResult,
  DescribeContext,
  ExitReason,
  HarnessAdapter,
} from "./types.js";
import type { DockerImageIdentity } from "../runner/docker.js";

// Where the host-built opencode home (config/, data/, opencode.json) is mounted
// in the agent container.
const CONTAINER_OPENCODE_HOME = "/harness-opencode";

export interface OpencodeAdapterOptions {
  // opencode model in "provider/model" form.
  model?: string;
  binPath?: string;
  extraArgs?: string[];
  // Reusable operator-managed opencode home.
  homeDir?: string;
  // Stored profile template copied to a temp runtime opencode home before use.
  homeTemplateDir?: string;
  instructions?: string;
  name?: string;
  // Arbitrary opencode config + skills/plugins/agent installed into an isolated home.
  spec?: OpencodeSpec;
}

const OPENCODE_SETUP_TIMEOUT_MS = (() => {
  const v = Number(process.env.METABENCH_OPENCODE_SETUP_TIMEOUT_MS);
  return Number.isFinite(v) && v > 0 ? v : 300_000;
})();

export class OpencodeAdapter implements HarnessAdapter {
  readonly name: string;
  private version: string | undefined;
  // Env that points opencode at the isolated config/data dirs (set during setup).
  private ocEnv: Record<string, string> = {};
  // The isolated home root (config/, data/, opencode.json) — mounted into the
  // agent container in containerize mode.
  private opencodeHome: string | undefined;
  private extProvenance: HarnessPluginProvenance | undefined;
  private setupPromise: Promise<void> | undefined;
  // Linux harness image holding the `opencode` CLI (containerize path only).
  private harnessImage: DockerImageIdentity | undefined;

  constructor(private readonly opts: OpencodeAdapterOptions = {}) {
    this.name = opts.name ?? "opencode";
  }

  get plugins(): HarnessPluginProvenance | undefined {
    return this.extProvenance;
  }

  private bin(): string {
    return this.opts.binPath ?? process.env.METABENCH_OPENCODE_BIN ?? "opencode";
  }

  async describe(ctx?: DescribeContext): Promise<{ version: string }> {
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
    await this.ensureSetup();
    return { version: this.version };
  }

  private ensureSetup(): Promise<void> {
    if (!this.setupPromise) this.setupPromise = this.doSetup();
    return this.setupPromise;
  }

  private async doSetup(): Promise<void> {
    // The opencode harness is always hermetic: build the isolated config/data
    // home for every run (never the host ~/.config/opencode) and only install the
    // extensions the spec actually defines. See opencodeSetupPlan.
    const plan = opencodeSetupPlan(this.opts.spec);
    if (plan.prepareHome) await this.prepareHome();
    if (plan.installExtensions) await this.installExtensions(this.opts.spec!);
  }

  // Build the isolated home (config/, data/, opencode.json). Run for EVERY
  // opencode run so the harness is hermetic and never reads the host
  // ~/.config/opencode + ~/.local/share/opencode (config, sessions, stored auth).
  private async prepareHome(): Promise<void> {
    const spec = this.opts.spec;

    // The harness config + data dirs are built from the spec and isolated from
    // the host (~/.config/opencode, ~/.local/share/opencode) — so the config
    // under test is the harness's. Identity must come from the environment;
    // fail fast if no provider auth is plausibly available.
    const operatorDir = this.opts.homeDir ?? process.env.METABENCH_OPENCODE_HOME;
    if (!operatorDir && !this.opts.homeTemplateDir && !hasOpencodeAuth(process.env, spec)) {
      throw new Error(
        "[opencode] no provider auth in the environment. The harness config is built from the spec " +
          "and isolated from the host ~/.config/opencode, so auth must be supplied explicitly: set a " +
          `provider key (one of ${OPENCODE_PROVIDER_ENV.slice(0, 4).join(", ")}, …) or define a ` +
          "provider in the config.",
      );
    }

    const home = this.opts.homeTemplateDir
      ? await copyProfileTemplateToTemp(this.opts.homeTemplateDir, "metabench-opencode-profile-")
      : operatorDir ?? (await mkdtemp(join(tmpdir(), "metabench-opencode-")));
    if ((operatorDir || this.opts.homeTemplateDir) && !hasOpencodeAuth(process.env, spec) && !(await hasOpencodeHomeAuth(home))) {
      throw new Error(
        "[opencode] no provider auth in the environment or stored harness profile. Set a provider key, " +
          "define a provider in the profile config, or create the profile from a home that contains auth/provider config.",
      );
    }
    this.opencodeHome = home;
    if (!operatorDir) {
      process.once("exit", () => {
        try {
          rmSync(home, { recursive: true, force: true });
        } catch {
          /* best effort */
        }
      });
    }

    const configHome = join(home, "config");
    const dataHome = join(home, "data");
    const configFile = join(home, "opencode.json");
    await mkdir(configHome, { recursive: true });
    await mkdir(dataHome, { recursive: true });

    // The arbitrary opencode.json — the "any configuration" surface. A copied
    // profile may already provide it; when the manifest supplies config, layer it
    // over the copied template instead of replacing provider/auth-bearing config.
    if (spec?.config || !(await fileExists(configFile))) {
      const existing = spec?.config ? await readJsonObjectIfExists(configFile) : undefined;
      const config = { $schema: "https://opencode.ai/config.json", ...(existing ?? {}), ...(spec?.config ?? {}) };
      await writeFile(configFile, JSON.stringify(config, null, 2) + "\n", "utf8");
    }

    // env that makes opencode use the isolated config/data dirs and our config file.
    this.ocEnv = {
      OPENCODE_CONFIG: configFile,
      XDG_CONFIG_HOME: configHome,
      XDG_DATA_HOME: dataHome,
    };
  }

  private async installExtensions(spec: OpencodeSpec): Promise<void> {
    const bin = this.bin();
    const home = this.opencodeHome!;
    const configHome = join(home, "config");

    // Skills are a filesystem drop: copy each SKILL.md dir into the isolated
    // global skills location, <XDG_CONFIG_HOME>/opencode/skills/<name>/.
    const skillInstalls = planSkillInstalls(spec.skills ?? [], join(configHome, "opencode"));
    const skillProvenance: { name: string; source: string }[] = [];
    for (const sk of skillInstalls) {
      const src = resolve(sk.source);
      try {
        await stat(join(src, "SKILL.md"));
      } catch {
        throw new Error(`[opencode] skill "${sk.name}" source has no SKILL.md: ${src}`);
      }
      process.stderr.write(`[opencode] setup: skill ${sk.name} <- ${src}\n`);
      await mkdir(dirname(sk.dest), { recursive: true });
      await cp(src, sk.dest, { recursive: true });
      skillProvenance.push({ name: sk.name, source: src });
    }

    for (const cmd of planOpencodePlugins(spec)) {
      process.stderr.write(`[opencode] setup: ${cmd.label}\n`);
      const res = await exec(bin, cmd.args, { env: this.ocEnv, timeoutMs: OPENCODE_SETUP_TIMEOUT_MS });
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
    const containerize = !!input.network?.containerize;
    // Defensive: normally a no-op (describe() already ran setup before the timed loop).
    await this.ensureSetup();

    const launchBin = containerize ? "opencode" : this.bin();
    const model = this.opts.model ?? process.env.METABENCH_OPENCODE_MODEL;
    const agent = this.opts.spec?.agent;
    const dirArg = containerize ? "/workspace" : input.workspaceDir;
    const prompt = this.opts.instructions ? `${this.opts.instructions}\n\n${input.prompt}` : input.prompt;
    const args = [
      "run",
      "--format", "json",
      ...(model ? ["-m", model] : []),
      ...(agent ? ["--agent", agent] : []),
      "--dir", dirArg,
      ...(this.opts.extraArgs ?? []),
      // `--` so a prompt beginning with `-` is treated as the positional message.
      "--", prompt,
    ];

    const transcriptPath = join(input.env.logDir, "transcript.json");
    const stderrPath = join(input.env.logDir, "opencode.stderr.log");
    await mkdir(dirname(transcriptPath), { recursive: true });

    const start = process.hrtime.bigint();
    let timedOut = false;

    // Always use the isolated config/data dirs (built in describe() for every run)
    // with the spec's config/skills/plugins — never the host ~/.config/opencode. In
    // containerize mode the home is mounted into the container and the XDG/config
    // env points at the mounted path; provider auth is forwarded via the launcher's docker env-file.
    const env: Record<string, string> = { FORCE_COLOR: "0", NO_COLOR: "1" };
    const configMounts: ConfigMount[] = [];
    let secretEnv: Record<string, string> | undefined;
    if (containerize) {
      if (this.opencodeHome) {
        configMounts.push({ hostDir: this.opencodeHome, containerDir: CONTAINER_OPENCODE_HOME });
        env.OPENCODE_CONFIG = `${CONTAINER_OPENCODE_HOME}/opencode.json`;
        env.XDG_CONFIG_HOME = `${CONTAINER_OPENCODE_HOME}/config`;
        env.XDG_DATA_HOME = `${CONTAINER_OPENCODE_HOME}/data`;
      }
      secretEnv = collectAuthEnv(this.name, process.env);
    } else {
      Object.assign(env, this.ocEnv);
    }

    const handle = await launchHarness({
      bin: launchBin,
      args,
      env,
      ...(secretEnv ? { secretEnv } : {}),
      workspaceDir: input.workspaceDir,
      network: toLaunchNetwork(input.network),
      ...(this.harnessImage ? { image: this.harnessImage } : {}),
      ...(configMounts.length ? { configMounts } : {}),
    });
    handle.stdin.end();

    // Agent wall-clock budget is optional: with no budget the run is never timed out.
    const wallClockBudget = input.budgets.wallClockSeconds;
    const timeout =
      wallClockBudget === undefined
        ? undefined
        : setTimeout(() => {
            timedOut = true;
            handle.kill("SIGTERM");
            setTimeout(() => {
              try { handle.kill("SIGKILL"); } catch { /* already dead */ }
            }, 5000);
          }, Math.max(1, Math.floor(wallClockBudget * 1000)));

    let stdoutCaptured = "";
    handle.stdout.on("data", (chunk: Buffer) => {
      stdoutCaptured += chunk.toString("utf8");
    });
    let stderrCaptured = "";
    handle.stderr.on("data", (chunk: Buffer) => {
      stderrCaptured += chunk.toString("utf8");
    });

    const exitCode = await new Promise<number | null>((resolvePromise) => {
      handle.onClose((code) => resolvePromise(code));
      handle.onError((err) => {
        stderrCaptured += `\nspawn error: ${err.message}\n`;
        resolvePromise(null);
      });
    });

    clearTimeout(timeout);
    const wallClockSeconds = Number(process.hrtime.bigint() - start) / 1e9;

    // opencode --format json may emit a final JSON array or JSONL; write it raw
    // for debugging, then parse with the pure helpers (array-or-JSONL tolerant).
    await writeFile(transcriptPath, stdoutCaptured, "utf8");
    if (stderrCaptured.length > 0) await appendFile(stderrPath, stderrCaptured, "utf8");

    const events = parseOpencodeEvents(stdoutCaptured);
    const usage = accumulateOpencodeUsage(events);
    const finalMessageText = extractOpencodeText(events) || undefined;
    const isError = hasOpencodeError(events);

    const exitReason: ExitReason = (() => {
      if (timedOut) return "timeout";
      if (isError) return "agent_error";
      if (exitCode === null) return "crashed";
      if (exitCode !== 0) return "agent_error";
      return "success";
    })();

    const completionParse = finalMessageText
      ? parseCompletionFromText(finalMessageText)
      : { errors: ["agent produced no final message"] };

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
      extra: { reasoning_output_tokens: usage.reasoningTokens },
    };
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
    return result;
  }
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function readJsonObjectIfExists(path: string): Promise<Record<string, unknown> | undefined> {
  if (!(await fileExists(path))) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(path, "utf8"));
  } catch (e) {
    throw new Error(`[opencode] invalid copied opencode config ${path}: ${(e as Error).message}`);
  }
  if (!isRecord(parsed) || Array.isArray(parsed)) {
    throw new Error(`[opencode] copied opencode config ${path} must be a JSON object`);
  }
  return parsed;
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

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}
