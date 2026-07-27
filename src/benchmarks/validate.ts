import { access, constants, readFile, readdir, stat } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import {
  findInstruction,
  loadManifest,
  resolveDockerConfig,
  resolveNetworkPolicy,
  type LoadedManifest,
  type DockerConfig,
  type Instruction,
} from "./manifest.js";
import type { GitHubIssueFetcher } from "./prompt.js";
import { isRemoteUrl } from "../runner/repo.js";

export interface ValidationIssue {
  level: "error" | "warning";
  message: string;
}

export interface ValidationOptions {
  deep?: boolean;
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
    issues.push({ level: "warning", message: `${judgeRunRel} is not executable` });
  }

  if (loaded.manifest.test_prompt_file) {
    const testPromptPath = join(loaded.dir, loaded.manifest.test_prompt_file);
    if (!(await isFile(testPromptPath))) {
      issues.push({ level: "error", message: `test_prompt_file not found: ${loaded.manifest.test_prompt_file}` });
    }
  }

  const instruction = findInstruction(loaded.manifest);

  if (!instruction.judge.command.includes(judgeRunRel)) {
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
    if (!check.exists) {
      issues.push({ level: "error", message: `script not found: ${check.rel}` });
      continue;
    }
    if (!check.executable) {
      issues.push({ level: "warning", message: `script not executable: ${check.rel}` });
    }
  }

  const dcfg = resolveDockerConfig(loaded.manifest, instruction);
  const dockerfileAbs = join(loaded.dir, dcfg.dockerfile);
  if (!(await isFile(dockerfileAbs))) {
    issues.push({ level: "error", message: `docker.dockerfile not found: ${dcfg.dockerfile}` });
  }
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
  allow(loaded.manifest.test_prompt_file);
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
  for (const rel of collectInstructionScripts(instruction)) allow(rel);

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
  if (loaded.manifest.test_prompt_file) {
    const abs = join(loaded.dir, loaded.manifest.test_prompt_file);
    if (await isFile(abs)) {
      files.push({ label: relative(loaded.dir, abs) || abs, content: await readFile(abs, "utf8") });
    }
  }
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
  for (const rel of collectInstructionScripts(instruction)) {
    const abs = await resolveReferencedScript(root, instruction, rel);
    const exists = await isFile(abs);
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
  if (instruction.workspace.type === "filesystem") {
    const workspacePath = join(root, instruction.workspace.path, rel);
    if (await isFile(workspacePath)) return workspacePath;
  }
  return benchmarkPath;
}

function collectInstructionScripts(instruction: Instruction): string[] {
  const expanded = (cmd: string): string => cmd.replace(/\{\{\w+\}\}/g, "<placeholder>");
  return collectScripts(expanded(instruction.judge.command));
}

function collectScripts(...cmds: string[]): string[] {
  const out = new Set<string>();
  for (const cmd of cmds) {
    const tokens = cmd.split(/\s+/);
    for (const tok of tokens) {
      if (tok.endsWith(".sh")) out.add(tok);
    }
  }
  return [...out];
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
