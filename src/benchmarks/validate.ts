import { access, constants, readFile, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import {
  findInstruction,
  loadManifest,
  normalizeBenchmarkRelativePath,
  resolveDockerConfig,
  resolveNetworkPolicy,
  type LoadedManifest,
  type Instruction,
} from "./manifest.js";
import type { GitHubIssueFetcher } from "./prompt.js";
import { isRemoteUrl } from "../runner/repo.js";
import { findUndeclaredAnswerMaskCandidates, isAnswerMaskDeclared } from "./answer-masks.js";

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

  const scriptChecksByInstruction = new Map<Instruction, ScriptCheck[]>();

  if (loaded.manifest.test_prompt_file) {
    const testPromptPath = join(loaded.dir, loaded.manifest.test_prompt_file);
    if (!(await isFile(testPromptPath))) {
      issues.push({ level: "error", message: `test_prompt_file not found: ${loaded.manifest.test_prompt_file}` });
    }
  }

  for (const instruction of loaded.manifest.instructions) {
    if (instruction.enabled === false) continue;

    if (instruction.workspace_template) {
      const workspace = join(loaded.dir, instruction.workspace_template);
      if (!(await isDir(workspace))) {
        issues.push({ level: "error", message: `instruction ${instruction.id}: workspace_template missing: ${workspace}` });
      }
    } else if (!instruction.workspace_repo) {
      // The schema .refine() already guarantees one is present; defensive only.
      issues.push({ level: "error", message: `instruction ${instruction.id}: must define workspace_template or workspace_repo` });
    }

    if (instruction.workspace_repo) {
      const repo = instruction.workspace_repo;
      if (!repo.ref) {
        issues.push({
          level: "warning",
          message: `instruction ${instruction.id}: workspace_repo.ref is unset — runs use the source's default-branch HEAD and are not reproducible; pin a commit or tag`,
        });
      }
      if (repo.history === "keep") {
        issues.push({
          level: "warning",
          message: `instruction ${instruction.id}: workspace_repo.history="keep" exposes full git history to the agent (defeats anti-cheat) — use "strip" or "squash"`,
        });
      }
      // Best-effort existence check for a local source; remote URLs are skipped.
      if (!isRemoteUrl(repo.source)) {
        const abs = isAbsolute(repo.source) ? repo.source : resolve(loaded.dir, repo.source);
        if (!(await isDir(abs)) && !(await isFile(abs))) {
          issues.push({
            level: "warning",
            message: `instruction ${instruction.id}: workspace_repo.source local path not found (may be provisioned externally): ${repo.source}`,
          });
        }
      }
    }

    if (instruction.reference.oracle_command) {
      const referenceDir = join(loaded.dir, "reference", instruction.id);
      if (!(await isDir(referenceDir))) {
        issues.push({ level: "warning", message: `instruction ${instruction.id}: reference/${instruction.id}/ missing — oracle command may fail` });
      }
    }

    const scriptChecks = await checkInstructionScripts(loaded.dir, instruction);
    scriptChecksByInstruction.set(instruction, scriptChecks);
    for (const check of scriptChecks) {
      if (!check.exists) {
        issues.push({ level: "error", message: `instruction ${instruction.id}: script not found: ${check.rel}` });
        continue;
      }
      if (!check.executable) {
        issues.push({ level: "warning", message: `instruction ${instruction.id}: script not executable: ${check.rel}` });
      }
    }

    const dcfg = resolveDockerConfig(loaded.manifest, instruction);
    const dockerfileAbs = join(loaded.dir, dcfg.dockerfile);
    if (!(await isFile(dockerfileAbs))) {
      issues.push({ level: "error", message: `instruction ${instruction.id}: docker.dockerfile not found: ${dcfg.dockerfile}` });
    }
    for (const m of dcfg.mounts) {
      if (!m.container.startsWith("/")) {
        issues.push({ level: "error", message: `instruction ${instruction.id}: docker mount.container must be absolute: ${m.container}` });
      }
      const hostAbs = m.host.startsWith("/") ? m.host : join(loaded.dir, m.host);
      if (!(await isFile(hostAbs)) && !(await isDir(hostAbs))) {
        issues.push({ level: "warning", message: `instruction ${instruction.id}: docker mount host path missing (may be external): ${m.host}` });
      }
    }
    for (const rel of instruction.answer_masks) {
      let normalizedRel: string;
      try {
        normalizedRel = normalizeBenchmarkRelativePath(rel);
      } catch (err) {
        issues.push({ level: "error", message: `instruction ${instruction.id}: invalid answer_masks path: ${(err as Error).message}` });
        continue;
      }
      const abs = resolve(loaded.dir, normalizedRel);
      const relToBenchmark = relative(loaded.dir, abs);
      if (relToBenchmark.startsWith("..") || isAbsolute(relToBenchmark)) {
        issues.push({ level: "error", message: `instruction ${instruction.id}: answer_masks path escapes benchmark dir: ${rel}` });
        continue;
      }
      if (!(await isFile(abs)) && !(await isDir(abs))) {
        issues.push({ level: "error", message: `instruction ${instruction.id}: answer_masks path not found: ${rel}` });
      }
    }

    const declaredAnswerMasks = new Set<string>();
    for (const rel of instruction.answer_masks) {
      try {
        declaredAnswerMasks.add(normalizeBenchmarkRelativePath(rel));
      } catch {
        // The invalid path was already reported above.
      }
    }
    const undeclaredAnswerMasks = (await findUndeclaredAnswerMaskCandidates(loaded.dir))
      .filter((candidate) => !isAnswerMaskDeclared(candidate, declaredAnswerMasks));
    if (undeclaredAnswerMasks.length > 0) {
      issues.push({
        level: "error",
        message: `instruction ${instruction.id}: answer-like judge files must be declared in answer_masks: ${undeclaredAnswerMasks.join(", ")}`,
      });
    }
  }

  try {
    findInstruction(loaded.manifest);
  } catch (err) {
    issues.push({ level: "error", message: (err as Error).message });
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
  scriptChecksByInstruction: Map<Instruction, ScriptCheck[]>,
): Promise<BenchmarkAudit> {
  const findings: AuditFinding[] = issues.map((issue) => ({
    level: issue.level,
    code: issue.level === "error" ? "baseline.validation_error" : "baseline.validation_warning",
    message: issue.message,
  }));

  for (const instruction of loaded.manifest.instructions) {
    if (instruction.enabled === false) continue;
    findings.push(...auditInstruction(loaded, instruction, scriptChecksByInstruction.get(instruction) ?? []));
  }

  findings.push(...(await auditPromptAndGuidance(loaded)));

  return {
    schema: "metabench/audit/v1",
    generated_at: new Date().toISOString(),
    manifestPath: loaded.manifestPath,
    suite: loaded.manifest.suite,
    task: loaded.manifest.task,
    findings,
    ok: !findings.some((f) => f.level === "error"),
  };
}

function auditInstruction(loaded: LoadedManifest, instruction: Instruction, scriptChecks: ScriptCheck[]): AuditFinding[] {
  const findings: AuditFinding[] = [];

  if (instruction.respond_command && instruction.judge_command) {
    findings.push({
      level: "pass",
      code: "isolation.respond_judge_split",
      instruction: instruction.id,
      message: "correctness uses isolated respond_command plus trusted judge_command",
    });
  } else if (instruction.runCommand) {
    findings.push({
      level: "error",
      code: "isolation.runCommand_unsupported",
      instruction: instruction.id,
      message: "runCommand is unsupported; use respond_command plus judge_command",
    });
  } else {
    findings.push({
      level: "error",
      code: "isolation.respond_judge_required",
      instruction: instruction.id,
      message: "instruction must define both respond_command and judge_command",
    });
  }

  if (instruction.reference.oracle_command) {
    findings.push({
      level: "pass",
      code: "oracle.command_present",
      instruction: instruction.id,
      message: "reference oracle command is present for seeded or reference-backed grading",
    });
  } else {
    findings.push({
      level: "warning",
      code: "oracle.command_absent",
      instruction: instruction.id,
      message:
        "no reference oracle command; committed expected outputs remain easier to memorize or hard-code",
    });
  }

  const network = resolveNetworkPolicy(loaded.manifest, instruction);
  findings.push({
    level: "pass",
    code: "harness.filesystem_sandboxed",
    instruction: instruction.id,
    message: `real harnesses are containerized by runner policy (network=${network.mode})`,
  });

  if (instruction.expectedOutputs.length > 0) {
    findings.push({
      level: "pass",
      code: "noop.required_outputs_declared",
      instruction: instruction.id,
      message: `expectedOutputs declares ${instruction.expectedOutputs.length} required output path(s)`,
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
  if (instruction.workspace_template) {
    const workspacePath = join(root, instruction.workspace_template, rel);
    if (await isFile(workspacePath)) return workspacePath;
  }
  return benchmarkPath;
}

function collectInstructionScripts(instruction: Instruction): string[] {
  const expanded = (cmd: string): string => cmd.replace(/\{\{\w+\}\}/g, "<placeholder>");
  const cmds = [
    instruction.runCommand,
    instruction.respond_command,
    instruction.judge_command,
    instruction.reference.oracle_command,
  ]
    .filter((c): c is string => !!c)
    .map(expanded);
  return collectScripts(...cmds);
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
