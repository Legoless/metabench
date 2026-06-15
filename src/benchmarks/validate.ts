import { access, constants, stat } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { findTrack, loadManifest } from "./manifest.js";
import { isRemoteUrl } from "../runner/repo.js";

export interface ValidationIssue {
  level: "error" | "warning";
  message: string;
}

export interface ValidationResult {
  manifestPath: string;
  issues: ValidationIssue[];
  ok: boolean;
}

export async function validateBenchmark(manifestPath: string): Promise<ValidationResult> {
  const issues: ValidationIssue[] = [];
  let loaded;
  try {
    loaded = await loadManifest(manifestPath);
  } catch (err) {
    issues.push({ level: "error", message: `manifest load failed: ${(err as Error).message}` });
    return { manifestPath, issues, ok: false };
  }

  // A prompt without the completion-contract section is only discovered after a
  // fully paid harness run (the run is demoted to agent_error when no contract
  // is emitted) — catch it at validate time instead.
  if (!loaded.prompt.includes("metabench/completion/v1")) {
    issues.push({
      level: "warning",
      message:
        "prompt does not mention the metabench/completion/v1 contract — real harness runs will be marked agent_error after full token spend",
    });
  }

  if (loaded.manifest.test_prompt_file) {
    const testPromptPath = join(loaded.dir, loaded.manifest.test_prompt_file);
    if (!(await isFile(testPromptPath))) {
      issues.push({ level: "error", message: `test_prompt_file not found: ${loaded.manifest.test_prompt_file}` });
    }
  }

  for (const track of loaded.manifest.tracks) {
    if (track.enabled === false) continue;

    if (track.workspace_template) {
      const workspace = join(loaded.dir, track.workspace_template);
      if (!(await isDir(workspace))) {
        issues.push({ level: "error", message: `track ${track.id}: workspace_template missing: ${workspace}` });
      }
    } else if (!track.workspace_repo) {
      // The schema .refine() already guarantees one is present; defensive only.
      issues.push({ level: "error", message: `track ${track.id}: must define workspace_template or workspace_repo` });
    }

    if (track.workspace_repo) {
      const repo = track.workspace_repo;
      if (!repo.ref) {
        issues.push({
          level: "warning",
          message: `track ${track.id}: workspace_repo.ref is unset — runs use the source's default-branch HEAD and are not reproducible; pin a commit or tag`,
        });
      }
      if (repo.history === "keep") {
        issues.push({
          level: "warning",
          message: `track ${track.id}: workspace_repo.history="keep" exposes full git history to the agent (defeats anti-cheat) — use "strip" or "squash"`,
        });
      }
      // Best-effort existence check for a local source; remote URLs are skipped.
      if (!isRemoteUrl(repo.source)) {
        const abs = isAbsolute(repo.source) ? repo.source : resolve(loaded.dir, repo.source);
        if (!(await isDir(abs)) && !(await isFile(abs))) {
          issues.push({
            level: "warning",
            message: `track ${track.id}: workspace_repo.source local path not found (may be provisioned externally): ${repo.source}`,
          });
        }
      }
    }

    const referenceDir = join(loaded.dir, "reference", track.id);
    if (!(await isDir(referenceDir))) {
      issues.push({ level: "warning", message: `track ${track.id}: reference/${track.id}/ missing — reference perf will fail` });
    }

    const expanded = (cmd: string): string => cmd.replace(/\{\{\w+\}\}/g, "<placeholder>");
    const cmds = [
      track.test_command,
      track.respond_command,
      track.judge_command,
      track.perf_command,
      track.reference.perf_command,
      track.reference.oracle_command,
    ]
      .filter((c): c is string => !!c)
      .map(expanded);
    const scriptPaths = collectScripts(...cmds);
    for (const rel of scriptPaths) {
      const abs = join(loaded.dir, rel);
      if (!(await isFile(abs))) {
        issues.push({ level: "error", message: `track ${track.id}: script not found: ${rel}` });
        continue;
      }
      if (!(await isExecutable(abs))) {
        issues.push({ level: "warning", message: `track ${track.id}: script not executable: ${rel}` });
      }
    }

    const dcfg = track.docker ?? loaded.manifest.docker;
    if (dcfg && dcfg.enabled !== false) {
      const dockerfileAbs = join(loaded.dir, dcfg.dockerfile);
      if (!(await isFile(dockerfileAbs))) {
        issues.push({ level: "error", message: `track ${track.id}: docker.dockerfile not found: ${dcfg.dockerfile}` });
      }
      for (const m of dcfg.mounts) {
        if (!m.container.startsWith("/")) {
          issues.push({ level: "error", message: `track ${track.id}: docker mount.container must be absolute: ${m.container}` });
        }
        const hostAbs = m.host.startsWith("/") ? m.host : join(loaded.dir, m.host);
        if (!(await isFile(hostAbs)) && !(await isDir(hostAbs))) {
          issues.push({ level: "warning", message: `track ${track.id}: docker mount host path missing (may be external): ${m.host}` });
        }
      }
    }
  }

  try {
    findTrack(loaded.manifest);
  } catch (err) {
    issues.push({ level: "error", message: (err as Error).message });
  }

  const ok = !issues.some((i) => i.level === "error");
  return { manifestPath, issues, ok };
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
