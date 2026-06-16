import { spawn } from "node:child_process";
import { createWriteStream, rmSync } from "node:fs";
import { appendFile, copyFile, cp, mkdtemp, mkdir, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { HarnessPluginProvenance } from "../results/schema.js";
import { exec } from "../util/exec.js";
import {
  buildPluginProvenance,
  hasPluginWork,
  planPluginSetup,
  planSkillInstalls,
  type ClaudeCodePluginSpec,
} from "./claude-code-plugins.js";
import { parseCompletionFromText } from "./completion.js";
import type { AdapterRunInput, AdapterRunResult, ExitReason, HarnessAdapter } from "./types.js";

export interface ClaudeCodeAdapterOptions {
  model?: string;
  binPath?: string;
  extraArgs?: string[];
  // Overrides the harness name in results (e.g. "claude-code-ruflo"), so a
  // plugin-augmented harness is reported as a distinct harness.
  name?: string;
  // When set, plugins/MCP servers are installed into an isolated CLAUDE_CONFIG_DIR
  // before the run (see ensurePluginSetup) and loaded for every repeat.
  plugins?: ClaudeCodePluginSpec;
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

export class ClaudeCodeAdapter implements HarnessAdapter {
  readonly name: string;
  private version: string | undefined;
  // Isolated config dir the plugins were installed into (set by ensurePluginSetup).
  private pluginConfigDir: string | undefined;
  private pluginProvenance: HarnessPluginProvenance | undefined;
  // Memoizes the one-time install so describe()/run() can both trigger it safely.
  private setupPromise: Promise<void> | undefined;

  constructor(private readonly opts: ClaudeCodeAdapterOptions = {}) {
    this.name = opts.name ?? "claude-code";
  }

  // Captured in describe() (before the repeat loop), so it is available even on
  // repeats that fail with an infra error after the agent ran.
  get plugins(): HarnessPluginProvenance | undefined {
    return this.pluginProvenance;
  }

  private bin(): string {
    return this.opts.binPath ?? process.env.METABENCH_CLAUDE_BIN ?? "claude";
  }

  async describe(): Promise<{ version: string }> {
    if (!this.version) {
      const res = await exec(this.bin(), ["--version"], { timeoutMs: 15_000 });
      const v = res.exitCode === 0 ? res.stdout.trim().split("\n")[0]!.trim() : "";
      this.version = v.length > 0 ? v : "claude-code-cli (version unknown)";
    }
    // The orchestrator times adapter.run externally and calls describe() once
    // before the repeat loop — so the slow plugin install belongs here, not in
    // run(), or it would be charged to the first repeat's wall-clock/cost.
    await this.ensurePluginSetup();
    return { version: this.version };
  }

  // Install the configured plugins/MCP servers into an isolated CLAUDE_CONFIG_DIR
  // (idempotent / memoized). No-op when no plugins are configured, so the bare
  // claude-code adapter is unaffected. Throws on any install failure — that
  // aborts the run before any repeat (a harness/config error, not an agent one).
  private ensurePluginSetup(): Promise<void> {
    if (!hasPluginWork(this.opts.plugins)) return Promise.resolve();
    if (!this.setupPromise) this.setupPromise = this.doPluginSetup(this.opts.plugins!);
    return this.setupPromise;
  }

  private async doPluginSetup(spec: ClaudeCodePluginSpec): Promise<void> {
    const bin = this.bin();
    // The host's real config (default ~/.claude, or whatever CLAUDE_CONFIG_DIR
    // the operator already set) — used only as a source of login credentials.
    const hostConfigDir = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude");

    const operatorDir = process.env.METABENCH_CLAUDE_CONFIG_DIR;
    const configDir = operatorDir ?? (await mkdtemp(join(tmpdir(), "metabench-claude-")));
    this.pluginConfigDir = configDir;
    // We created an ephemeral dir holding a copied OAuth token — best-effort
    // shred it on exit. An operator-supplied dir is left for reuse/inspection.
    if (!operatorDir) {
      process.once("exit", () => {
        try {
          rmSync(configDir, { recursive: true, force: true });
        } catch {
          /* best effort */
        }
      });
    }

    const env = { CLAUDE_CONFIG_DIR: configDir };
    await this.seedCredentials(configDir, hostConfigDir);

    // Skills are a filesystem drop (no install command): copy each SKILL.md dir
    // into <configDir>/skills/<name>, where personal-scope skills auto-load and
    // resolve as /<name> on the next `claude -p` session. Done first so a bad
    // source fails fast before the slower network installs.
    const skillInstalls = planSkillInstalls(spec.skills ?? [], configDir);
    const skillProvenance: { name: string; source: string }[] = [];
    for (const sk of skillInstalls) {
      const src = resolve(sk.source);
      try {
        await stat(join(src, "SKILL.md"));
      } catch {
        throw new Error(
          `[claude-code] skill "${sk.name}" source has no SKILL.md: ${src}`,
        );
      }
      process.stderr.write(`[claude-code] plugin setup: skill ${sk.name} <- ${src}\n`);
      await mkdir(dirname(sk.dest), { recursive: true });
      await cp(src, sk.dest, { recursive: true });
      skillProvenance.push({ name: sk.name, source: src });
    }

    for (const cmd of planPluginSetup(spec)) {
      process.stderr.write(`[claude-code] plugin setup: ${cmd.label}\n`);
      const res = await exec(bin, cmd.args, { env, timeoutMs: PLUGIN_SETUP_TIMEOUT_MS });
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
    const pluginList = await exec(bin, ["plugin", "list", "--json"], { env, timeoutMs: 30_000 });
    const marketplaceList = await exec(bin, ["plugin", "marketplace", "list", "--json"], {
      env,
      timeoutMs: 30_000,
    });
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
    });
  }

  // Claude's login lives in the default config dir/keychain, so a fresh isolated
  // CLAUDE_CONFIG_DIR is "Not logged in" until we seed credentials. Order:
  // 1) ANTHROPIC_API_KEY in the env => claude uses it, nothing to seed;
  // 2) a host .credentials.json file (Linux/CI) => copy it;
  // 3) macOS keychain => export it into the isolated dir.
  private async seedCredentials(configDir: string, hostConfigDir: string): Promise<void> {
    if (process.env.ANTHROPIC_API_KEY) return;
    const dest = join(configDir, ".credentials.json");

    try {
      await copyFile(join(hostConfigDir, ".credentials.json"), dest);
      return;
    } catch {
      /* no file-based creds — try the keychain below */
    }

    if (process.platform === "darwin") {
      const res = await exec(
        "security",
        ["find-generic-password", "-s", "Claude Code-credentials", "-w"],
        { timeoutMs: 15_000 },
      );
      if (res.exitCode === 0 && res.stdout.trim().length > 0) {
        await writeFile(dest, res.stdout.trim() + "\n", { mode: 0o600 });
        return;
      }
    }

    throw new Error(
      "[claude-code] could not seed credentials into the isolated plugin config dir " +
        "(no ANTHROPIC_API_KEY, no host .credentials.json, no macOS keychain entry). " +
        "Log in with `claude` on this host, or set ANTHROPIC_API_KEY.",
    );
  }

  async run(input: AdapterRunInput): Promise<AdapterRunResult> {
    // Defensive: normally a no-op here because describe() already ran the install
    // (and the orchestrator always calls describe() first), so this does not add
    // install time to the measured run.
    await this.ensurePluginSetup();

    const bin = this.bin();
    const model = this.opts.model ?? process.env.METABENCH_CLAUDE_MODEL;
    const args = [
      "-p",
      "--output-format", "stream-json",
      "--verbose",
      "--dangerously-skip-permissions",
      ...(model ? ["--model", model] : []),
      ...(this.opts.extraArgs ?? []),
    ];

    const transcriptPath = join(input.env.logDir, "transcript.ndjson");
    const stderrPath = join(input.env.logDir, "claude-code.stderr.log");
    await mkdir(dirname(transcriptPath), { recursive: true });

    const start = process.hrtime.bigint();
    let tokensIn = 0;
    let tokensOut = 0;
    let cacheReadTokens = 0;
    let cacheCreationTokens = 0;
    let costUsd = 0;
    let modelId: string | undefined;
    let terminalReason: string | undefined;
    let isError = false;
    let timedOut = false;
    let killedForBudget = false;
    let finalMessageText: string | undefined;

    const child = spawn(bin, args, {
      cwd: input.workspaceDir,
      env: {
        ...process.env,
        FORCE_COLOR: "0",
        NO_COLOR: "1",
        // Point claude at the isolated config dir holding the installed plugins
        // (user-scope installs load automatically); absent for the bare adapter.
        ...(this.pluginConfigDir ? { CLAUDE_CONFIG_DIR: this.pluginConfigDir } : {}),
      },
      stdio: ["pipe", "pipe", "pipe"],
    });

    child.stdin.write(input.prompt);
    child.stdin.end();

    const transcript = createWriteStream(transcriptPath, { flags: "a" });

    const timeoutMs = Math.max(1, Math.floor(input.budgets.wallClockSeconds * 1000));
    const timeout = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      setTimeout(() => {
        try { child.kill("SIGKILL"); } catch { /* already dead */ }
      }, 5000);
    }, timeoutMs);

    const enforceBudget = (): void => {
      if (input.budgets.tokensIn && tokensIn > input.budgets.tokensIn) killedForBudget = true;
      if (input.budgets.tokensOut && tokensOut > input.budgets.tokensOut) killedForBudget = true;
      if (input.budgets.costUsd && costUsd > input.budgets.costUsd) killedForBudget = true;
      if (killedForBudget) {
        child.kill("SIGTERM");
        setTimeout(() => {
          try { child.kill("SIGKILL"); } catch { /* already dead */ }
        }, 5000);
      }
    };

    const handleLine = (line: string): void => {
      if (line.length === 0) return;
      transcript.write(line + "\n");
      let event: unknown;
      try {
        event = JSON.parse(line);
      } catch {
        return;
      }
      if (!isRecord(event)) return;

      if (event.type === "system" && event.subtype === "init") {
        const m = event.model;
        if (typeof m === "string") modelId = m;
      }

      if (event.type === "assistant" && isRecord(event.message)) {
        const usage = event.message.usage;
        if (isRecord(usage)) {
          const u = usage as UsageBlock;
          if (typeof u.input_tokens === "number") tokensIn = Math.max(tokensIn, u.input_tokens);
          if (typeof u.output_tokens === "number") tokensOut += u.output_tokens;
          if (typeof u.cache_read_input_tokens === "number") {
            cacheReadTokens = Math.max(cacheReadTokens, u.cache_read_input_tokens);
          }
          if (typeof u.cache_creation_input_tokens === "number") {
            cacheCreationTokens = Math.max(cacheCreationTokens, u.cache_creation_input_tokens);
          }
        }
        enforceBudget();
      }

      if (event.type === "result") {
        if (typeof event.total_cost_usd === "number") costUsd = event.total_cost_usd;
        if (typeof event.result === "string") finalMessageText = event.result;
        const usage = event.usage;
        if (isRecord(usage)) {
          if (typeof usage.input_tokens === "number") tokensIn = usage.input_tokens;
          if (typeof usage.output_tokens === "number") tokensOut = usage.output_tokens;
          if (typeof usage.cache_read_input_tokens === "number") cacheReadTokens = usage.cache_read_input_tokens;
          if (typeof usage.cache_creation_input_tokens === "number") cacheCreationTokens = usage.cache_creation_input_tokens;
        }
        if (typeof event.terminal_reason === "string") terminalReason = event.terminal_reason;
        if (event.is_error === true || event.subtype === "error") isError = true;
      }
    };

    let lineBuffer = "";
    child.stdout.on("data", (chunk: Buffer) => {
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
    child.stderr.on("data", (chunk: Buffer) => {
      stderrCaptured += chunk.toString("utf8");
    });

    const exitCode = await new Promise<number | null>((resolvePromise) => {
      child.on("close", (code) => resolvePromise(code));
      child.on("error", (err) => {
        stderrCaptured += `\nspawn error: ${(err as Error).message}\n`;
        resolvePromise(null);
      });
    });

    clearTimeout(timeout);
    if (lineBuffer.trim()) handleLine(lineBuffer);
    await new Promise<void>((res) => transcript.end(res));

    const wallClockSeconds = Number(process.hrtime.bigint() - start) / 1e9;

    if (stderrCaptured.length > 0) {
      await appendFile(stderrPath, stderrCaptured, "utf8");
    }

    const exitReason: ExitReason = (() => {
      if (killedForBudget) return "budget_exhausted";
      if (timedOut) return "timeout";
      if (isError) return "agent_error";
      if (exitCode === null) return "crashed";
      if (exitCode !== 0 && terminalReason !== "completed") return "agent_error";
      return "success";
    })();

    const completionParse = finalMessageText
      ? parseCompletionFromText(finalMessageText)
      : { errors: ["agent produced no final message"] };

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
    if (modelId) result.modelId = modelId;
    if (finalMessageText) result.finalMessage = finalMessageText;
    if (completionParse.contract) result.completion = completionParse.contract;
    if (completionParse.errors.length > 0) result.completionErrors = completionParse.errors;
    if (this.pluginProvenance) result.plugins = this.pluginProvenance;
    return result;
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

