import { access, constants, readFile, readdir, stat } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import {
  findInstruction,
  loadManifest,
  normalizeBenchmarkRelativePath,
  resolveDockerBuildContexts,
  resolveDockerConfig,
  resolveNetworkPolicy,
  type LoadedManifest,
  type DockerConfig,
  type Instruction,
} from "./manifest.js";
import type { GitHubIssueFetcher } from "./prompt.js";
import { isRemoteUrl } from "../runner/repo.js";
import {
  benchmarkImageTag,
  buildImage,
  ensureDockerAvailable,
  prepareBenchmarkImage,
} from "../runner/docker.js";

export interface ValidationIssue {
  level: "error" | "warning";
  message: string;
}

export interface ValidationOptions {
  deep?: boolean;
  build?: boolean;
  fetchIssue?: GitHubIssueFetcher;
  env?: NodeJS.ProcessEnv;
}

export interface AuditFinding {
  level: "pass" | "warning" | "error";
  code: string;
  message: string;
  instruction?: string;
  path?: string;
}

export interface BenchmarkAudit {
  schema: "metabench/audit/v1";
  generated_at: string;
  manifestPath: string;
  suite: string;
  task: string;
  findings: AuditFinding[];
  ok: boolean;
}

export interface AuditReport {
  schema: "metabench/audit-report/v1";
  generated_at: string;
  audits: BenchmarkAudit[];
  ok: boolean;
}

export interface ValidationResult {
  manifestPath: string;
  issues: ValidationIssue[];
  ok: boolean;
  audit?: BenchmarkAudit;
}

interface ScriptCheck {
  rel: string;
  exists: boolean;
  executable: boolean;
  error?: string;
}

export async function validateBenchmark(
  manifestPath: string,
  options: ValidationOptions = {},
): Promise<ValidationResult> {
  const issues: ValidationIssue[] = [];
  let loaded;
  try {
    loaded = await loadManifest(manifestPath, {
      ...(options.fetchIssue ? { fetchIssue: options.fetchIssue } : {}),
      ...(options.env ? { env: options.env } : {}),
    });
  } catch (err) {
    const message = `manifest load failed: ${(err as Error).message}`;
    issues.push({ level: "error", message });
    return {
      manifestPath,
      issues,
      ok: false,
      audit: options.deep ? failedLoadAudit(manifestPath, message) : undefined,
    };
  }

  const scriptChecksByInstruction = new Map<string, ScriptCheck[]>();
  const judgeRunRel = "judge/run.sh";
  const judgeRunPath = join(loaded.dir, judgeRunRel);
  if (!(await isFile(judgeRunPath))) {
    issues.push({ level: "error", message: `${judgeRunRel} is required` });
  } else if (!(await isExecutable(judgeRunPath))) {
    issues.push({ level: "error", message: `${judgeRunRel} is not executable` });
  }

  const instruction = findInstruction(loaded.manifest);

  if (!invokesScript(instruction.judge.command, judgeRunRel)) {
    issues.push({ level: "error", message: `judge.command must invoke ${judgeRunRel}` });
  }

  if (instruction.workspace.type === "filesystem") {
    const workspace = join(loaded.dir, instruction.workspace.path);
    if (!(await isDir(workspace))) {
      issues.push({ level: "error", message: `workspace.path missing: ${workspace}` });
    }
  }

  if (instruction.workspace.type === "git") {
    const repo = instruction.workspace;
    if (!repo.ref) {
      issues.push({
        level: "warning",
        message: "workspace.ref is unset — runs use the source's default-branch HEAD and are not reproducible; pin a commit or tag",
      });
    }
    if (repo.history === "keep") {
      issues.push({
        level: "warning",
        message: 'workspace.history="keep" exposes full git history to the agent (defeats anti-cheat) — use "strip" or "squash"',
      });
    }
    // Best-effort existence check for a local source; remote URLs are skipped.
    if (!isRemoteUrl(repo.source)) {
      const abs = isAbsolute(repo.source) ? repo.source : resolve(loaded.dir, repo.source);
      if (!(await isDir(abs)) && !(await isFile(abs))) {
        issues.push({
          level: "warning",
          message: `workspace.source local path not found (may be provisioned externally): ${repo.source}`,
        });
      }
    }
  }

  const scriptChecks = await checkInstructionScripts(loaded.dir, instruction);
  scriptChecksByInstruction.set(instruction.id, scriptChecks);
  for (const check of scriptChecks) {
    if (check.error) {
      issues.push({ level: "error", message: `invalid referenced file: ${check.error}` });
      continue;
    }
    if (!check.exists) {
      issues.push({ level: "error", message: `referenced file not found: ${check.rel}` });
      continue;
    }
    // judge/run.sh has its own (error-level) exec-bit check above; only other
    // shell scripts get the warning here — non-script helpers need no exec bit.
    if (check.rel !== judgeRunRel && check.rel.endsWith(".sh") && !check.executable) {
      issues.push({ level: "warning", message: `script not executable: ${check.rel}` });
    }
  }

  const dcfg = resolveDockerConfig(loaded.manifest, instruction);
  const dockerfileAbs = join(loaded.dir, dcfg.dockerfile);
  const dockerfileExists = await isFile(dockerfileAbs);
  if (!dockerfileExists) {
    issues.push({ level: "error", message: `docker.dockerfile not found: ${dcfg.dockerfile}` });
  }
  issues.push(...(await checkAnswerMasking(loaded.dir, instruction.judge.command)));
  issues.push(...(await checkRootEntries(loaded, instruction, dcfg)));
  issues.push(...(await checkJudgeLanguageStack(loaded.dir, instruction, dcfg.dockerfile)));
  for (const m of dcfg.mounts) {
    if (!m.container.startsWith("/")) {
      issues.push({ level: "error", message: `docker mount.container must be absolute: ${m.container}` });
    }
    const hostAbs = m.host.startsWith("/") ? m.host : join(loaded.dir, m.host);
    if (!(await isFile(hostAbs)) && !(await isDir(hostAbs))) {
      issues.push({ level: "warning", message: `docker mount host path missing (may be external): ${m.host}` });
    }
  }

  if (options.build && dockerfileExists) {
    issues.push(...(await checkDockerBuild(loaded, dcfg)));
  }

  const ok = !issues.some((i) => i.level === "error");
  const audit = options.deep ? await buildAudit(loaded, issues, scriptChecksByInstruction) : undefined;
  return {
    manifestPath,
    issues,
    ok: ok && (audit?.ok ?? true),
    audit,
  };
}

export function buildAuditReport(audits: BenchmarkAudit[]): AuditReport {
  return {
    schema: "metabench/audit-report/v1",
    generated_at: new Date().toISOString(),
    audits,
    ok: audits.every((a) => a.ok),
  };
}

async function buildAudit(
  loaded: LoadedManifest,
  issues: ValidationIssue[],
  scriptChecksByInstruction: Map<string, ScriptCheck[]>,
): Promise<BenchmarkAudit> {
  const findings: AuditFinding[] = issues.map((issue) => ({
    level: issue.level,
    code: issue.level === "error" ? "baseline.validation_error" : "baseline.validation_warning",
    message: issue.message,
  }));

  const instruction = findInstruction(loaded.manifest);
  findings.push(...auditInstruction(loaded, instruction, scriptChecksByInstruction.get(instruction.id) ?? []));

  findings.push(...(await auditPromptAndGuidance(loaded)));

  return {
    schema: "metabench/audit/v1",
    generated_at: new Date().toISOString(),
    manifestPath: loaded.manifestPath,
    suite: loaded.manifest.suite,
    task: loaded.manifest.id,
    findings,
    ok: !findings.some((f) => f.level === "error"),
  };
}

const CODE_LANGUAGES_WITH_NATIVE_JUDGES = new Set([
  "go",
  "golang",
  "javascript",
  "js",
  "node",
  "nodejs",
  "ruby",
  "swift",
  "typescript",
  "ts",
]);

const PYTHON_RUNTIME_RE = /(?:^|\s)(?:python3?|python:)|#!\s*(?:\/usr\/bin\/env\s+python3?|.*\/python3?)\b|FROM\s+python:/im;

async function checkJudgeLanguageStack(
  root: string,
  instruction: Instruction,
  dockerfileRel: string,
): Promise<ValidationIssue[]> {
  const language = instruction.language?.trim().toLowerCase();
  if (!language || language === "python" || language === "py" || !CODE_LANGUAGES_WITH_NATIVE_JUDGES.has(language)) {
    return [];
  }

  const issues: ValidationIssue[] = [];
  const artifacts: Array<{ label: string; content: string }> = [
    { label: "judge.command", content: instruction.judge.command },
  ];
  for (const rel of [dockerfileRel, ...(await listJudgeArtifactFiles(root))]) {
    const abs = join(root, rel);
    if (rel.endsWith(".py")) {
      issues.push({
        level: "error",
        message: `declared language "${language}" must not use a Python judge artifact: ${rel}`,
      });
      continue;
    }
    if (await isFile(abs)) {
      artifacts.push({ label: rel, content: await readFile(abs, "utf8") });
    }
  }

  for (const artifact of artifacts) {
    if (PYTHON_RUNTIME_RE.test(artifact.content)) {
      issues.push({
        level: "error",
        message: `declared language "${language}" must not use a Python judge stack (${artifact.label})`,
      });
    }
  }
  return issues;
}

async function listJudgeArtifactFiles(root: string): Promise<string[]> {
  const judgeRoot = join(root, "judge");
  if (!(await isDir(judgeRoot))) return [];
  const out: string[] = [];
  async function walk(absDir: string, relDir: string): Promise<void> {
    for (const entry of await readdir(absDir, { withFileTypes: true })) {
      const rel = relDir ? join(relDir, entry.name) : entry.name;
      const abs = join(absDir, entry.name);
      if (entry.isDirectory()) {
        await walk(abs, rel);
      } else if (entry.isFile()) {
        out.push(join("judge", rel));
      }
    }
  }
  await walk(judgeRoot, "");
  return out.sort();
}

// A benchmark root may contain only the manifest itself and the files/dirs the
// manifest actually references — stray entries (`.DS_Store`, scratch notes,
// leftover tooling) are validation errors.
async function checkRootEntries(
  loaded: LoadedManifest,
  instruction: Instruction,
  dcfg: DockerConfig,
): Promise<ValidationIssue[]> {
  const allowed = new Set<string>([basename(loaded.manifestPath), "judge", "AGENTS.md", "CLAUDE.md"]);
  const allow = (rel: string | undefined): void => {
    if (!rel) return;
    const head = rel.split(/[\\/]/, 1)[0];
    if (head) allowed.add(head);
  };
  allow(loaded.manifest.prompt);
  allow(loaded.manifest.prompt_source?.snapshot_file);
  allow(dcfg.dockerfile);
  if (instruction.workspace.type === "filesystem") {
    allow(instruction.workspace.path);
  } else if (!isRemoteUrl(instruction.workspace.source) && !isAbsolute(instruction.workspace.source)) {
    allow(instruction.workspace.source);
  }
  for (const mount of dcfg.mounts) {
    if (!mount.host.startsWith("/")) allow(mount.host);
  }
  for (const reference of await collectInstructionScripts(loaded.dir, instruction)) allow(reference.path);

  const unexpected = (await readdir(loaded.dir)).filter((entry) => !allowed.has(entry)).sort();
  return unexpected.map((entry) => ({
    level: "error" as const,
    message: `unexpected entry in benchmark root: ${entry} (keep only the manifest and the files/dirs it references)`,
  }));
}

function auditInstruction(loaded: LoadedManifest, instruction: Instruction, scriptChecks: ScriptCheck[]): AuditFinding[] {
  const findings: AuditFinding[] = [];

  findings.push({
    level: "pass",
    code: "isolation.judge",
    instruction: instruction.id,
    message: `grading uses a single judge command (sandbox=${instruction.judge.sandbox})`,
  });

  const network = resolveNetworkPolicy(loaded.manifest, instruction);
  findings.push({
    level: "pass",
    code: "harness.filesystem_sandboxed",
    instruction: instruction.id,
    message: `real harnesses are containerized by runner policy (network=${network.mode})`,
  });

  if (instruction.output.files.length > 0) {
    findings.push({
      level: "pass",
      code: "noop.required_outputs_declared",
      instruction: instruction.id,
      message: `output.files declares ${instruction.output.files.length} required output path(s)`,
    });
  } else if (instruction.output.includeWorkspace) {
    findings.push({
      level: "pass",
      code: "noop.include_workspace",
      instruction: instruction.id,
      message: "output.includeWorkspace grades the whole agent workspace",
    });
  }

  for (const check of scriptChecks) {
    if (check.exists) {
      findings.push({
        level: "pass",
        code: "script.exists",
        instruction: instruction.id,
        path: check.rel,
        message: `referenced script exists: ${check.rel}`,
      });
    } else {
      findings.push({
        level: "error",
        code: "script.missing",
        instruction: instruction.id,
        path: check.rel,
        message: `referenced script is missing: ${check.rel}`,
      });
    }
  }

  return findings;
}

async function auditPromptAndGuidance(loaded: LoadedManifest): Promise<AuditFinding[]> {
  const files: Array<{ label: string; content: string }> = [
    { label: loaded.promptArtifact.label, content: loaded.promptArtifact.text },
  ];
  for (const abs of explicitGuidanceFiles(loaded.dir)) {
    if (await isFile(abs)) {
      files.push({ label: relative(loaded.dir, abs) || abs, content: await readFile(abs, "utf8") });
    }
  }

  const findings: AuditFinding[] = [];
  for (const file of files) {
    const hits = leakPatternHits(file.content);
    if (hits.length === 0) {
      findings.push({
        level: "pass",
        code: "prompt.no_static_leak_markers",
        path: file.label,
        message: `no static answer-leak markers found in ${file.label}`,
      });
    } else {
      findings.push({
        level: "warning",
        code: "prompt.possible_answer_leak",
        path: file.label,
        message: `possible answer-leak marker(s) in ${file.label}: ${hits.join(", ")}`,
      });
    }
  }
  return findings;
}

function failedLoadAudit(manifestPath: string, message: string): BenchmarkAudit {
  return {
    schema: "metabench/audit/v1",
    generated_at: new Date().toISOString(),
    manifestPath,
    suite: "<unknown>",
    task: "<unknown>",
    findings: [{ level: "error", code: "baseline.manifest_load_failed", message }],
    ok: false,
  };
}

const LEAK_PATTERNS: Array<{ label: string; pattern: RegExp }> = [
  { label: "expected_hex", pattern: /\bexpected[_-]?hex\b/i },
  { label: "expected_*", pattern: /\bexpected_[a-z0-9_]+\b/i },
  { label: "truth.json", pattern: /\btruth\.json\b/i },
  { label: "answer key", pattern: /\banswer\s+key\b/i },
  { label: "correct answer", pattern: /\bcorrect\s+answer\b/i },
  { label: "/_shared", pattern: /\/_shared\b/i },
  { label: "parity-fixtures.json", pattern: /\bparity-fixtures\.json\b/i },
];

function leakPatternHits(content: string): string[] {
  return LEAK_PATTERNS.filter(({ pattern }) => pattern.test(content)).map(({ label }) => label);
}

function explicitGuidanceFiles(root: string): string[] {
  return [join(root, "AGENTS.md"), join(root, "CLAUDE.md")];
}

async function checkInstructionScripts(root: string, instruction: Instruction): Promise<ScriptCheck[]> {
  const checks: ScriptCheck[] = [];
  for (const reference of await collectInstructionScripts(root, instruction)) {
    let rel;
    try {
      rel = normalizeBenchmarkRelativePath(reference.path);
    } catch (err) {
      checks.push({
        rel: reference.path,
        exists: false,
        executable: false,
        error: (err as Error).message,
      });
      continue;
    }
    if (rel.includes("*") || rel.includes("?") || rel.includes("[")) continue;
    const workspacePrefix =
      instruction.workspace.type === "filesystem" ? `${instruction.workspace.path}/` : undefined;
    const outputRel = workspacePrefix && rel.startsWith(workspacePrefix)
      ? rel.slice(workspacePrefix.length)
      : rel;
    if (
      instruction.output.files.includes(outputRel) ||
      (instruction.output.includeWorkspace && workspacePrefix && rel.startsWith(workspacePrefix))
    ) {
      continue;
    }
    const abs = await resolveReferencedScript(root, instruction, rel);
    const exists = await isFile(abs);
    if (!exists && !reference.required) continue;
    checks.push({
      rel,
      exists,
      executable: exists ? await isExecutable(abs) : false,
    });
  }
  return checks;
}

async function resolveReferencedScript(root: string, instruction: Instruction, rel: string): Promise<string> {
  const benchmarkPath = join(root, rel);
  if (await isFile(benchmarkPath)) return benchmarkPath;
  if (
    instruction.workspace.type === "filesystem" &&
    !rel.startsWith(`${instruction.workspace.path}/`)
  ) {
    const workspacePath = join(root, instruction.workspace.path, rel);
    if (await isFile(workspacePath)) return workspacePath;
  }
  return benchmarkPath;
}

const METABENCH_INPUTS_ASSIGNMENT = /(^|[\s;&|(`])METABENCH_INPUTS=(?!\s*$)/m;

// The judge container EXECUTES agent-authored code (judge.command builds and
// runs the agent's output), so metabench mounts an answers-stripped copy of the
// fixtures and exports it as $METABENCH_INPUTS (src/runner/answers.ts). A judge
// that re-points that variable at the committed fixtures hands the answer key
// back to the agent's own program, which then scores 1.0 without computing
// anything. The framework cannot stop a judge from doing this, so validation
// does: catching it here is what keeps it out of CI and out of new benchmarks.
// Any assignment of METABENCH_INPUTS (in judge.command or judge/*.sh) is suspect:
// the framework already supplies a masked one, so overriding it can only widen
// what agent code sees.
async function checkAnswerMasking(root: string, judgeCommand: string): Promise<ValidationIssue[]> {
  const issues: ValidationIssue[] = [];
  if (METABENCH_INPUTS_ASSIGNMENT.test(judgeCommand)) {
    issues.push({
      level: "error",
      message:
        `judge.command assigns METABENCH_INPUTS; metabench already provides it as an ` +
        `answers-stripped copy of judge/fixtures.json. Overriding it exposes the ` +
        `expected values to the agent's own program, which is graded in this container.`,
    });
  }
  const judgeDir = join(root, "judge");
  let entries: string[];
  try {
    entries = await readdir(judgeDir);
  } catch {
    return issues;
  }
  for (const entry of entries.sort()) {
    if (!/\.(sh|bash)$/.test(entry)) continue;
    let text: string;
    try {
      text = await readFile(join(judgeDir, entry), "utf8");
    } catch {
      continue;
    }
    if (METABENCH_INPUTS_ASSIGNMENT.test(text)) {
      issues.push({
        level: "error",
        message:
          `judge/${entry} assigns METABENCH_INPUTS; metabench already provides it as an ` +
          `answers-stripped copy of judge/fixtures.json. Overriding it exposes the ` +
          `expected values to the agent's own program, which is graded in this container.`,
      });
    }
  }
  return issues;
}

async function collectInstructionScripts(root: string, instruction: Instruction): Promise<ScriptReference[]> {
  const workspace =
    instruction.workspace.type === "filesystem" ? `${instruction.workspace.path}/` : "$WORKSPACE/";
  const expanded = (cmd: string): string =>
    cmd.replace(/\{\{workspace\}\}\//g, workspace).replace(/\{\{\w+\}\}/g, "<placeholder>");
  const sources = [expanded(instruction.judge.command)];
  // judge/run.sh invokes helpers of its own (judge/respond.cjs, fixtures, ...)
  // that a judge.command token scan alone never sees.
  const judgeRunPath = join(root, "judge", "run.sh");
  if (await isFile(judgeRunPath)) {
    sources.push(await readFile(judgeRunPath, "utf8"));
  }
  return collectScripts(...sources);
}

// File extensions treated as referenced files when they appear as bare tokens
// in judge.command or judge/run.sh.
const REFERENCED_FILE_EXTENSIONS = [
  ".sh", ".py", ".rb", ".js", ".cjs", ".mjs", ".ts", ".swift", ".go", ".json", ".mpd", ".ldr", ".md", ".txt", ".csv",
];

const ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const SHELL_SCRIPT_RUNNERS = new Set(["sh", "bash", "dash", "zsh", "source", "."]);

interface ShellWord {
  value: string;
  command?: string;
  argument?: number;
  produced?: boolean;
}

interface ScriptReference {
  path: string;
  required: boolean;
}

interface Heredoc {
  delimiter: string;
  stripTabs: boolean;
}

function collectScripts(...cmds: string[]): ScriptReference[] {
  const out = new Map<string, boolean>();
  for (const cmd of cmds) {
    const produced = new Set<string>();
    for (const word of scanShellWords(cmd)) {
      const rawPath = referencedFile(word.value);
      if (rawPath && REFERENCED_FILE_EXTENSIONS.some((ext) => rawPath.endsWith(ext))) {
        let path = rawPath;
        try {
          path = normalizeBenchmarkRelativePath(rawPath);
        } catch {
          // Keep invalid paths verbatim so the validation error names the authored value.
        }
        if (word.produced) {
          produced.add(path);
          if (!out.has(path)) out.set(path, false);
        } else {
          out.set(path, !produced.has(path) || out.get(path) === true);
        }
      }
    }
  }
  return [...out].map(([path, required]) => ({ path, required }));
}

function invokesScript(command: string, rel: string): boolean {
  const commands: string[][] = [];
  for (const word of scanShellWords(command)) {
    if (word.argument === 0) commands.push([]);
    if (word.argument !== undefined) commands.at(-1)?.push(word.value);
  }
  return commands.some((argv) => invokesScriptArgv(argv, rel));
}

function invokesScriptArgv(argv: string[], rel: string): boolean {
  let command = argv;
  while (command.length > 0) {
    const name = basename(command[0]!);
    if (name === "env" || name === "exec") {
      command = unwrapCommand(command, name);
      continue;
    }
    const candidate = SHELL_SCRIPT_RUNNERS.has(name) ? shellScriptArgument(command, name) : command[0];
    return candidate?.replace(/^\/benchmark\//, "").replace(/^\.\//, "") === rel;
  }
  return false;
}

function unwrapCommand(argv: string[], wrapper: "env" | "exec"): string[] {
  let index = 1;
  while (index < argv.length) {
    const arg = argv[index]!;
    if (arg === "--") {
      index += 1;
      break;
    }
    if (wrapper === "env" && arg === "-") {
      index += 1;
      break;
    }
    if (arg.startsWith("-")) {
      const takesArgument =
        wrapper === "exec"
          ? arg === "-a"
          : ["-u", "--unset", "-C", "--chdir", "-S", "--split-string", "--argv0"].includes(arg);
      index += takesArgument ? 2 : 1;
      continue;
    }
    if (wrapper === "env" && ASSIGNMENT_RE.test(arg)) {
      index += 1;
      continue;
    }
    break;
  }
  return argv.slice(index);
}

function shellScriptArgument(argv: string[], runner: string): string | undefined {
  if (runner === "source" || runner === ".") return argv[1] === "--" ? argv[2] : argv[1];

  for (let index = 1; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === "--") return argv[index + 1];
    if (arg === "-" || !arg.startsWith("-")) return arg === "-" ? undefined : arg;
    if (arg === "--rcfile" || arg === "--init-file") {
      index += 1;
      continue;
    }
    if (arg.startsWith("--")) continue;
    if (arg.slice(1).includes("c") || arg.slice(1).includes("s")) return undefined;
    if (arg.endsWith("o") || arg.endsWith("O")) index += 1;
  }
  return undefined;
}

// ponytail: this recognizes only validation-relevant shell syntax; use a real
// parser if benchmark commands grow shell expansions or multiline quoting.
function scanShellWords(command: string): ShellWord[] {
  const words: ShellWord[] = [];
  const heredocs: Heredoc[] = [];
  let outputTarget = false;
  let inputTarget = false;
  let pendingHeredoc: Pick<Heredoc, "stripTabs"> | undefined;

  for (const line of command.split(/\r?\n/)) {
    const heredoc = heredocs[0];
    if (heredoc) {
      const candidate = heredoc.stripTabs ? line.replace(/^\t+/, "") : line;
      if (candidate === heredoc.delimiter) heredocs.shift();
      continue;
    }

    let commandName: string | undefined;
    let commandArgument = 0;
    let commandPosition = true;
    for (const raw of tokenizeShellLine(line)) {
      if (/^(?:&&|\|\||[;&|(){}])$/.test(raw)) {
        commandName = undefined;
        commandArgument = 0;
        commandPosition = true;
        continue;
      }

      if (pendingHeredoc) {
        const delimiter = cleanShellWord(raw);
        if (delimiter !== undefined) heredocs.push({ ...pendingHeredoc, delimiter });
        pendingHeredoc = undefined;
        continue;
      }

      const heredocOperator = raw.match(/^\d*<<(-?)([^<].*)?$/);
      if (heredocOperator) {
        const stripTabs = heredocOperator[1] === "-";
        const delimiter = heredocOperator[2];
        if (delimiter) {
          const cleaned = cleanShellWord(delimiter);
          if (cleaned !== undefined) heredocs.push({ stripTabs, delimiter: cleaned });
        } else {
          pendingHeredoc = { stripTabs };
        }
        continue;
      }

      if (outputTarget) {
        const value = cleanShellWord(raw);
        if (value !== undefined) words.push({ value, produced: true });
        outputTarget = false;
        continue;
      }
      if (/^(?:\d+|&)?>>?$/.test(raw)) {
        outputTarget = true;
        continue;
      }
      const attachedOutput = raw.match(/^(?:\d+|&)?>>?(.+)$/);
      if (attachedOutput) {
        const value = cleanShellWord(attachedOutput[1]!);
        if (value !== undefined) words.push({ value, produced: true });
        continue;
      }

      if (/^\d*<$/u.test(raw)) {
        inputTarget = true;
        continue;
      }
      const attachedInput = raw.match(/^\d*<(?![<>&])(.+)$/);
      if (attachedInput) {
        const value = cleanShellWord(attachedInput[1]!);
        if (value !== undefined) words.push({ value });
        continue;
      }
      if (/^\d*<>/.test(raw) || /^\d*<&/.test(raw) || /^\d*<<</.test(raw)) continue;

      const value = cleanShellWord(raw);
      if (value === undefined) {
        if (commandPosition) commandPosition = false;
        continue;
      }
      if (inputTarget) {
        words.push({ value });
        inputTarget = false;
        continue;
      }
      if (ASSIGNMENT_RE.test(value)) {
        const separator = value.indexOf("=");
        const assigned = cleanShellWord(value.slice(separator + 1));
        if (assigned !== undefined) {
          words.push({
            value: assigned,
            command: commandName,
            produced: value.slice(0, separator) === "METABENCH_OUT",
          });
        }
        continue;
      }

      if (commandPosition) {
        commandName = value;
        commandArgument = 0;
        commandPosition = false;
      }
      words.push({ value, command: commandName, argument: commandArgument });
      commandArgument += 1;
    }
  }
  return words;
}

function tokenizeShellLine(line: string): string[] {
  const tokens: string[] = [];
  let token = "";
  let quote: "'" | '"' | undefined;
  let escaped = false;
  const flush = (): void => {
    if (token) tokens.push(token);
    token = "";
  };

  for (let i = 0; i < line.length; i += 1) {
    const char = line[i]!;
    if (quote) {
      token += char;
      if (char === quote && !escaped) quote = undefined;
      escaped = char === "\\" && !escaped;
      if (char !== "\\") escaped = false;
      continue;
    }
    if (char === "#" && token === "") break;
    if (char === "'" || char === '"') {
      quote = char;
      token += char;
      continue;
    }
    if (/\s/.test(char)) {
      flush();
      continue;
    }
    if ((char === "<" || char === ">") && token && !/^\d*[<>]*$/.test(token)) flush();
    if (char === "&" && (token.endsWith(">") || token.endsWith("<") || line[i + 1] === ">")) {
      token += char;
      continue;
    }
    if (";&|(){}".includes(char)) {
      flush();
      if ((char === "&" || char === "|") && line[i + 1] === char) {
        tokens.push(char + char);
        i += 1;
      } else {
        tokens.push(char);
      }
      continue;
    }
    token += char;
  }
  flush();
  return tokens;
}

function cleanShellWord(word: string): string | undefined {
  if (word.startsWith('"') || word.startsWith("'") || word.endsWith('"') || word.endsWith("'")) {
    if (word.length < 2 || word.at(-1) !== word[0]) return undefined;
    word = word.slice(1, -1);
  }
  return word && !/\s/.test(word) ? word : undefined;
}

function referencedFile(word: string): string | undefined {
  const path = word
    .replace(/^-{1,2}[^=]+=/, "")
    .replace(/^\/benchmark\//, "")
    .replace(/^\$\{?SCRIPT_DIR\}?\//, "judge/");
  if (
    !path ||
    path.includes("$") ||
    path.includes("://") ||
    path.startsWith("-") ||
    path.startsWith("/")
  ) {
    return undefined;
  }
  return path;
}

// Opt-in (`benchmark validate --build`): prove the benchmark image builds, using
// the same tag the runner derives so a later run reuses the cached image.
async function checkDockerBuild(loaded: LoadedManifest, dcfg: DockerConfig): Promise<ValidationIssue[]> {
  try {
    await ensureDockerAvailable();
    const instruction = findInstruction(loaded.manifest);
    const slug = `${loaded.manifest.suite}-${loaded.manifest.id}`;
    const finalImageRef = benchmarkImageTag(dcfg.image, slug);
    const baseImage = await buildImage(
      loaded.dir,
      dcfg.dockerfile,
      dcfg.prepare ? benchmarkImageTag(undefined, `${slug}-base`) : finalImageRef,
      dcfg.build_args,
      dcfg.target,
      resolveDockerBuildContexts(loaded.dir, dcfg.build_contexts),
    );
    if (dcfg.prepare) {
      if (instruction.workspace.type !== "filesystem") {
        throw new Error("docker.prepare requires a filesystem workspace");
      }
      await prepareBenchmarkImage(
        baseImage,
        join(loaded.dir, instruction.workspace.path),
        finalImageRef,
        dcfg.prepare,
      );
    }
    return [];
  } catch (err) {
    return [{ level: "error", message: `docker build failed: ${(err as Error).message}` }];
  }
}

async function isFile(p: string): Promise<boolean> {
  try { return (await stat(p)).isFile(); } catch { return false; }
}

async function isDir(p: string): Promise<boolean> {
  try { return (await stat(p)).isDirectory(); } catch { return false; }
}

async function isExecutable(p: string): Promise<boolean> {
  try {
    await access(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}
