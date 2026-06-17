import { readFileSync } from "node:fs";
import { resolve } from "node:path";

// Pure parser for a .env file's contents → key/value map. Handles blank lines,
// `#` comments, an optional `export ` prefix, single/double-quoted values
// (double quotes unescape \n \t \r \\ \"), and trailing ` # comment` on
// unquoted values. No variable expansion.
export function parseDotenv(content: string): Record<string, string> {
  const out: Record<string, string> = {};
  const unescape: Record<string, string> = { n: "\n", t: "\t", r: "\r", '"': '"', "\\": "\\" };
  for (const raw of content.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.length === 0 || line.startsWith("#")) continue;
    const body = line.startsWith("export ") ? line.slice("export ".length).trimStart() : line;
    const eq = body.indexOf("=");
    if (eq <= 0) continue;
    const key = body.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = body.slice(eq + 1).trim();
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
      value = value.slice(1, -1).replace(/\\([ntr"\\])/g, (_m, c: string) => unescape[c] ?? c);
    } else if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
      value = value.slice(1, -1);
    } else {
      const hash = value.indexOf(" #");
      if (hash >= 0) value = value.slice(0, hash).trimEnd();
    }
    out[key] = value;
  }
  return out;
}

export interface LoadDotenvResult {
  path?: string;
  applied: string[];
}

// Load a .env file into process.env. Standard precedence: variables already set
// in the real environment WIN — .env only fills in the unset ones. A missing
// file is a no-op. Returns the file read and the names (never the values) of the
// keys applied, for non-secret logging.
export function loadDotenv(opts: { cwd?: string; file?: string } = {}): LoadDotenvResult {
  const cwd = opts.cwd ?? process.cwd();
  const path = resolve(cwd, opts.file && opts.file.length > 0 ? opts.file : ".env");
  let content: string;
  try {
    content = readFileSync(path, "utf8");
  } catch {
    return { applied: [] };
  }
  const parsed = parseDotenv(content);
  const applied: string[] = [];
  for (const [key, value] of Object.entries(parsed)) {
    if (process.env[key] === undefined) {
      process.env[key] = value;
      applied.push(key);
    }
  }
  return { path, applied };
}
