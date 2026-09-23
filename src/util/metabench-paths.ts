import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export function userHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.HOME ? resolve(env.HOME) : homedir();
}

export function expandHome(path: string, env: NodeJS.ProcessEnv = process.env): string {
  const home = userHome(env);
  if (path === "~") return home;
  if (path.startsWith("~/") || path.startsWith("~\\")) return join(home, path.slice(2));
  return path;
}

export function projectMetabenchHome(cwd: string = process.cwd()): string {
  return resolve(cwd, ".metabench");
}

export function userMetabenchHome(env: NodeJS.ProcessEnv = process.env): string {
  return resolve(userHome(env), ".metabench");
}

export function metabenchHomes(
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): string[] {
  const configured = env.METABENCH_HOME?.trim();
  if (configured) return [resolve(expandHome(configured, env))];
  return uniquePaths([projectMetabenchHome(cwd), userMetabenchHome(env)]);
}

// Root of the bundled authoring skills (this repo's top-level `skills/`),
// resolved relative to the compiled module at `dist/util/`. Mirrors how the
// built-in benchmarks and harnesses roots are located.
export function builtInSkillsRoot(): string {
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  return resolve(moduleDir, "..", "..", "skills");
}

// Metabench's own package root (the parent of the compiled `dist/`).
export function metabenchPackageRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
}

export function uniquePaths(paths: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const path of paths.map((p) => resolve(p))) {
    if (seen.has(path)) continue;
    seen.add(path);
    out.push(path);
  }
  return out;
}
