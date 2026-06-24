import { copyFile, mkdir, opendir, readFile, writeFile, stat } from "node:fs/promises";
import { dirname, join } from "node:path";

export interface RefreshOptions {
  benchmarksRoot: string;
  suite: string;
  coingenPath: string;
}

export async function refreshFixtures(opts: RefreshOptions): Promise<{ copied: number; suiteFile: string }> {
  const suiteDir = join(opts.benchmarksRoot, opts.suite);
  const suiteFile = join(suiteDir, "suite.json");
  await assertExists(suiteFile, `Suite manifest not found: ${suiteFile}`);

  const suiteRaw = await readFile(suiteFile, "utf8");
  const suite = (JSON.parse(suiteRaw) ?? {}) as Record<string, unknown>;
  const shared = (suite.shared as { parity_fixtures?: string } | undefined) ?? {};
  const fixturesRel = shared.parity_fixtures ?? "_shared/parity-fixtures.json";

  const sourceFixtures = await findFileByName(opts.coingenPath, "algorithm-parity-v1.json");
  if (!sourceFixtures) {
    throw new Error(`Source fixtures not found under ${opts.coingenPath}`);
  }

  const targetFixtures = join(suiteDir, fixturesRel);
  await mkdir(dirname(targetFixtures), { recursive: true });
  await copyFile(sourceFixtures, targetFixtures);

  const commit = await readCoingenHead(opts.coingenPath);
  if (commit) {
    suite.vendored_from = {
      ...(typeof suite.vendored_from === "object" ? (suite.vendored_from as Record<string, unknown>) : {}),
      repo: "CoinGen",
      commit,
      copied_at: new Date().toISOString().slice(0, 10),
    };
    await writeFile(suiteFile, JSON.stringify(suite, null, 2) + "\n", "utf8");
  }

  return { copied: 1, suiteFile };
}

async function assertExists(path: string, message: string): Promise<void> {
  try {
    await stat(path);
  } catch {
    throw new Error(message);
  }
}

async function findFileByName(root: string, filename: string): Promise<string | undefined> {
  const skipDirs = new Set([".build", ".git", ".swiftpm", "DerivedData", "node_modules"]);
  const dir = await opendir(root);
  for await (const entry of dir) {
    const fullPath = join(root, entry.name);
    if (entry.isFile() && entry.name === filename) return fullPath;
    if (entry.isDirectory() && !skipDirs.has(entry.name)) {
      const found = await findFileByName(fullPath, filename);
      if (found) return found;
    }
  }
  return undefined;
}

async function readCoingenHead(coingenPath: string): Promise<string | undefined> {
  try {
    const head = await readFile(join(coingenPath, ".git", "HEAD"), "utf8");
    const m = head.trim().match(/^ref: (.+)$/);
    if (!m) return head.trim().slice(0, 12);
    const refPath = join(coingenPath, ".git", m[1]!);
    const sha = (await readFile(refPath, "utf8")).trim();
    return sha.slice(0, 12);
  } catch {
    return undefined;
  }
}
