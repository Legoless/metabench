import { spawn } from "node:child_process";
import { createWriteStream, rmSync } from "node:fs";
import { appendFile, cp, mkdtemp, mkdir, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { HarnessPluginProvenance } from "../results/schema.js";
import { exec } from "../util/exec.js";
import {
  buildCodexProvenance,
  codexConfigArgs,
  codexLoginPlan,
  hasCodexAuth,
  hasCodexWork,
  planCodexSetup,
  planSkillInstalls,
  type CodexExtensionSpec,
} from "./codex-config.js";
import { parseCompletionFromText } from "./completion.js";
import type { AdapterRunInput, AdapterRunResult, ExitReason, HarnessAdapter } from "./types.js";

export interface CodexAdapterOptions {
  model?: string;
  binPath?: string;
  extraArgs?: string[];
  // Overrides the harness name in results (e.g. "codex-foo") so a configured
  // variant is reported as a distinct harness.
  name?: string;
  // Plugins / MCP / skills / config installed into an isolated CODEX_HOME.
  extensions?: CodexExtensionSpec;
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

export class CodexAdapter implements HarnessAdapter {
  readonly name: string;
  private version: string | undefined;
  private codexHome: string | undefined;
  private extProvenance: HarnessPluginProvenance | undefined;
  private setupPromise: Promise<void> | undefined;

  constructor(private readonly opts: CodexAdapterOptions = {}) {
    this.name = opts.name ?? "codex";
  }

  // Captured in describe() (before the repeat loop), so it is available even on
  // repeats that fail with an infra error after the agent ran.
  get plugins(): HarnessPluginProvenance | undefined {
    return this.extProvenance;
  }

  private bin(): string {
    return this.opts.binPath ?? process.env.METABENCH_CODEX_BIN ?? "codex";
  }

  async describe(): Promise<{ version: string }> {
    if (!this.version) {
      const res = await exec(this.bin(), ["--version"], { timeoutMs: 15_000 });
      const v = res.exitCode === 0 ? res.stdout.trim().split("\n")[0]!.trim() : "";
      this.version = v.length > 0 ? v : "codex-cli (version unknown)";
    }
    // The orchestrator times adapter.run externally and calls describe() once
    // before the repeat loop, so the one-time setup belongs here (not in run),
    // or it would be charged to the first repeat's wall-clock/cost.
    await this.ensureSetup();
    return { version: this.version };
  }

  private ensureSetup(): Promise<void> {
    if (!hasCodexWork(this.opts.extensions)) return Promise.resolve();
    if (!this.setupPromise) this.setupPromise = this.doSetup(this.opts.extensions!);
    return this.setupPromise;
  }

  private async doSetup(spec: CodexExtensionSpec): Promise<void> {
    const bin = this.bin();

    // The harness config is built entirely from the spec and never reads the
    // host ~/.codex — so identity must come from the environment. codex exec
    // authenticates from CODEX_HOME/auth.json, so fail fast (before any install)
    // if there is no token to seed it with.
    const login = codexLoginPlan(process.env);
    if (!login || !hasCodexAuth(process.env)) {
      throw new Error(
        "[codex] no Codex auth in the environment. The harness CODEX_HOME is built from the spec and " +
          "never reads ~/.codex, so authentication must be supplied explicitly: set OPENAI_API_KEY " +
          "(API billing) or CODEX_ACCESS_TOKEN (ChatGPT plan) before running a Codex harness.",
      );
    }

    const operatorDir = process.env.METABENCH_CODEX_HOME;
    const codexHome = operatorDir ?? (await mkdtemp(join(tmpdir(), "metabench-codex-")));
    this.codexHome = codexHome;
    if (!operatorDir) {
      process.once("exit", () => {
        try {
          rmSync(codexHome, { recursive: true, force: true });
        } catch {
          /* best effort */
        }
      });
    }

    const env = { CODEX_HOME: codexHome };

    // Seed auth.json from the env token (login reads it from stdin). Without
    // this, `codex exec` against the fresh home is 401 Unauthorized.
    process.stderr.write("[codex] setup: login (auth.json from env token)\n");
    const loginRes = await exec(bin, login.args, { env, input: login.token, timeoutMs: 60_000 });
    if (loginRes.exitCode !== 0) {
      throw new Error(
        `[codex] login failed: exit=${loginRes.exitCode}\n${loginRes.stderr || loginRes.stdout}`,
      );
    }

    // Skills are a filesystem drop: copy each SKILL.md dir into
    // <CODEX_HOME>/skills/<name>/. Done before installs so a bad source fails fast.
    const skillInstalls = planSkillInstalls(spec.skills ?? [], codexHome);
    const skillProvenance: { name: string; source: string }[] = [];
    for (const sk of skillInstalls) {
      const src = resolve(sk.source);
      try {
        await stat(join(src, "SKILL.md"));
      } catch {
        throw new Error(`[codex] skill "${sk.name}" source has no SKILL.md: ${src}`);
      }
      process.stderr.write(`[codex] setup: skill ${sk.name} <- ${src}\n`);
      await mkdir(dirname(sk.dest), { recursive: true });
      await cp(src, sk.dest, { recursive: true });
      skillProvenance.push({ name: sk.name, source: src });
    }

    for (const cmd of planCodexSetup(spec)) {
      process.stderr.write(`[codex] setup: ${cmd.label}\n`);
      const res = await exec(bin, cmd.args, { env, timeoutMs: CODEX_SETUP_TIMEOUT_MS });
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
    const pluginList = await exec(bin, ["plugin", "list", "--json"], { env, timeoutMs: 30_000 });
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
    });
  }

  async run(input: AdapterRunInput): Promise<AdapterRunResult> {
    // Defensive: normally a no-op (describe() already ran setup before the timed
    // loop), so this does not add setup time to the measured run.
    await this.ensureSetup();

    const bin = this.bin();
    const model = this.opts.model ?? process.env.METABENCH_CODEX_MODEL;
    const lastMessagePath = join(input.env.logDir, "codex-last-message.txt");
    const args = [
      "exec",
      "--json",
      "--color", "never",
      "--skip-git-repo-check",
      // The harness phase runs unsandboxed on the host (same trust boundary as
      // the claude-code adapter); the agent must freely edit the workspace and
      // run build/test commands without interactive approval.
      "--dangerously-bypass-approvals-and-sandbox",
      "-C", input.workspaceDir,
      "--output-last-message", lastMessagePath,
      ...(model ? ["-m", model] : []),
      ...codexConfigArgs(this.opts.extensions?.config),
      ...(this.opts.extraArgs ?? []),
    ];

    const transcriptPath = join(input.env.logDir, "transcript.ndjson");
    const stderrPath = join(input.env.logDir, "codex.stderr.log");
    await mkdir(dirname(transcriptPath), { recursive: true });

    const start = process.hrtime.bigint();
    let tokensIn = 0;
    let tokensOut = 0;
    let cacheReadTokens = 0;
    let reasoningTokens = 0;
    let modelId: string | undefined = model;
    let isError = false;
    let timedOut = false;
    let killedForBudget = false;

    const child = spawn(bin, args, {
      cwd: input.workspaceDir,
      env: {
        ...process.env,
        FORCE_COLOR: "0",
        NO_COLOR: "1",
        // Use the isolated home with the spec's plugins/skills/mcp + seeded auth;
        // absent for the bare codex harness (which uses the host ~/.codex).
        ...(this.codexHome ? { CODEX_HOME: this.codexHome } : {}),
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

      // Capture the model id if codex advertises it on the thread/turn events.
      if (!modelId && typeof event.model === "string") modelId = event.model;

      if (event.type === "turn.completed" && isRecord(event.usage)) {
        const u = event.usage as CodexUsage;
        // codex aggregates a whole `exec` (incl. internal tool/model steps) into
        // ONE turn.completed carrying the turn's cumulative totals — verified: a
        // multi-shell-command run emitted a single event whose input_tokens
        // already covered every step. So take it as the totals (last wins if more
        // than one ever fires), the way the claude adapter takes the final
        // result.usage. cached_input/reasoning are subsets of input/output.
        if (typeof u.input_tokens === "number") tokensIn = u.input_tokens;
        if (typeof u.output_tokens === "number") tokensOut = u.output_tokens;
        if (typeof u.cached_input_tokens === "number") cacheReadTokens = u.cached_input_tokens;
        if (typeof u.reasoning_output_tokens === "number") reasoningTokens = u.reasoning_output_tokens;
        enforceBudget();
      }

      if (event.type === "error" || event.type === "turn.failed") isError = true;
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

    let finalMessageText: string | undefined;
    try {
      const m = (await readFile(lastMessagePath, "utf8")).trim();
      if (m.length > 0) finalMessageText = m;
    } catch {
      /* no last-message file (e.g. the run errored before producing one) */
    }

    const exitReason: ExitReason = (() => {
      if (killedForBudget) return "budget_exhausted";
      if (timedOut) return "timeout";
      if (isError) return "agent_error";
      if (exitCode === null) return "crashed";
      if (exitCode !== 0) return "agent_error";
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
      cacheCreationTokens: 0,
      // Codex does not report a dollar cost; consumers use the token counts.
      costUsd: 0,
      wallClockSeconds,
      rawTranscriptPath: transcriptPath,
      extra: { reasoning_output_tokens: reasoningTokens },
    };
    if (modelId) result.modelId = modelId;
    if (finalMessageText) result.finalMessage = finalMessageText;
    if (completionParse.contract) result.completion = completionParse.contract;
    if (completionParse.errors.length > 0) result.completionErrors = completionParse.errors;
    if (this.extProvenance) result.plugins = this.extProvenance;
    return result;
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}
