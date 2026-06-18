import { createHash } from "node:crypto";
import { readFile, writeFile, mkdir, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, relative } from "node:path";
import type { PerfResultJson } from "../results/schema.js";
import { hostInfo } from "../util/env.js";
import { shouldIgnore } from "./ignore.js";

const CACHE_PATH = join(homedir(), ".metabench", "refcache.json");

export interface CacheKey {
  suite: string;
  task: string;
  track: string;
  referenceSha: string;
  envFingerprint: string;
}

// The cached reference perf carries the aggregated extras (cv/unreliable) so a
// cache hit keeps the same provenance a fresh measurement records.
export type StoredPerf = PerfResultJson & { cv?: number; unreliable?: boolean };

export interface CacheEntry extends CacheKey {
  perf: StoredPerf;
  measured_at: string;
  ttl_seconds: number;
}

interface CacheFile {
  schema: "metabench/refcache/v2";
  entries: CacheEntry[];
}

export async function lookupReferencePerf(key: CacheKey): Promise<CacheEntry | undefined> {
  const file = await loadCache();
  const now = Date.now();
  for (const entry of file.entries) {
    if (
      entry.suite === key.suite &&
      entry.task === key.task &&
      entry.track === key.track &&
      entry.referenceSha === key.referenceSha &&
      entry.envFingerprint === key.envFingerprint
    ) {
      const measured = Date.parse(entry.measured_at);
      if (!Number.isFinite(measured)) continue;
      if (now - measured < entry.ttl_seconds * 1000) {
        return entry;
      }
    }
  }
  return undefined;
}

export async function storeReferencePerf(
  key: CacheKey,
  perf: StoredPerf,
  ttlSeconds: number,
): Promise<void> {
  const file = await loadCache();
  const filtered = file.entries.filter(
    (e) =>
      !(
        e.suite === key.suite &&
        e.task === key.task &&
        e.track === key.track &&
        e.referenceSha === key.referenceSha &&
        e.envFingerprint === key.envFingerprint
      ),
  );
  filtered.push({
    ...key,
    perf,
    measured_at: new Date().toISOString(),
    ttl_seconds: ttlSeconds,
  });
  await mkdir(dirname(CACHE_PATH), { recursive: true });
  await writeFile(
    CACHE_PATH,
    JSON.stringify({ schema: "metabench/refcache/v2", entries: filtered }, null, 2),
    "utf8",
  );
}

export function hostFingerprint(): string {
  const h = hostInfo();
  return createHash("sha256")
    .update(`${h.os}|${h.arch}|${h.cpu}|${h.cores}`)
    .digest("hex")
    .slice(0, 16);
}

export function imageFingerprint(image: { ref: string; id: string }): string {
  return createHash("sha256").update(`${image.ref}|${image.id}`).digest("hex").slice(0, 16);
}

export async function fingerprintReferenceWorkspace(dir: string): Promise<string> {
  const files: { rel: string; sha: string }[] = [];
  await walk(dir, dir, files);
  files.sort((a, b) => a.rel.localeCompare(b.rel));
  const composite = createHash("sha256");
  for (const f of files) {
    composite.update(f.rel);
    composite.update(":");
    composite.update(f.sha);
    composite.update("\n");
  }
  return composite.digest("hex").slice(0, 16);
}

async function walk(root: string, dir: string, out: { rel: string; sha: string }[]): Promise<void> {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (shouldIgnore(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      await walk(root, full, out);
    } else if (entry.isFile()) {
      const rel = relative(root, full);
      const buf = await readFile(full);
      const sha = createHash("sha256").update(buf).digest("hex");
      out.push({ rel, sha });
    }
  }
}

async function loadCache(): Promise<CacheFile> {
  try {
    const raw = await readFile(CACHE_PATH, "utf8");
    const parsed = JSON.parse(raw) as CacheFile;
    if (parsed.schema !== "metabench/refcache/v2") {
      return { schema: "metabench/refcache/v2", entries: [] };
    }
    return parsed;
  } catch {
    return { schema: "metabench/refcache/v2", entries: [] };
  }
}

