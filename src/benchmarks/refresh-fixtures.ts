import { copyFile, mkdir, readFile, writeFile, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";

export interface RefreshOptions {
  benchmarksRoot: string;
  suite: string;
  coingenPath: string;
}

export async function refreshFixtures(opts: RefreshOptions): Promise<{ copied: number; suiteFile: string }> {
  const suiteDir = join(opts.benchmarksRoot, opts.suite);
  const suiteFile = join(suiteDir, "suite.yaml");
  await assertExists(suiteFile, `Suite manifest not found: ${suiteFile}`);

  const suiteRaw = await readFile(suiteFile, "utf8");
  const suite = (parseYaml(suiteRaw) ?? {}) as Record<string, unknown>;
  const shared = (suite.shared as { parity_fixtures?: string } | undefined) ?? {};
  const fixturesRel = shared.parity_fixtures ?? "_shared/parity-fixtures.json";

  const sourceFixtures = resolve(
    opts.coingenPath,
    "MiningKit/Tests/MiningKitTests/Resources/algorithm-parity-v1.json",
  );
  await assertExists(sourceFixtures, `Source fixtures not found at ${sourceFixtures}`);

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
    await writeFile(suiteFile, stringifyYaml(suite), "utf8");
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
