import { createHash } from "node:crypto";
import { readdir, readFile, readlink, stat } from "node:fs/promises";
import { join } from "node:path";
import type { HarnessPluginProvenance } from "../results/schema.js";

export async function extensionContentSha256(root: string): Promise<string> {
  const hash = createHash("sha256");
  await hashDirectory(root, "", hash);
  return hash.digest("hex");
}

export async function marketplaceProvenance(
  sources: readonly string[],
  contentPaths: readonly string[] = sources,
): Promise<HarnessPluginProvenance["marketplaces"]> {
  return Promise.all(sources.map(async (source, index) => {
    const entry: HarnessPluginProvenance["marketplaces"][number] = {
      source: safeProvenanceSource(source),
    };
    try {
      if ((await stat(contentPaths[index] ?? source)).isDirectory()) {
        entry.content_sha256 = await extensionContentSha256(contentPaths[index] ?? source);
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
    }
    return entry;
  }));
}

export function safeProvenanceSource(source: string): string {
  if (/^https?:\/\//i.test(source)) {
    try {
      const url = new URL(source);
      url.username = "";
      url.password = "";
      url.search = "";
      return url.toString();
    } catch {
      return "remote";
    }
  }
  if (
    source.startsWith(".") ||
    source.startsWith("~") ||
    source.startsWith("/") ||
    /^[A-Za-z]:[\\/]/.test(source)
  ) {
    return source.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || "local";
  }
  return source;
}

async function hashDirectory(
  dir: string,
  relativeDir: string,
  hash: ReturnType<typeof createHash>,
): Promise<void> {
  const entries = await readdir(dir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const path = join(dir, entry.name);
    const relativePath = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      hash.update(`d\0${relativePath}\0`);
      await hashDirectory(path, relativePath, hash);
    } else if (entry.isFile()) {
      hash.update(`f\0${relativePath}\0`);
      hash.update(await readFile(path));
    } else if (entry.isSymbolicLink()) {
      hash.update(`l\0${relativePath}\0${await readlink(path)}\0`);
    } else {
      hash.update(`o\0${relativePath}\0`);
    }
  }
}
