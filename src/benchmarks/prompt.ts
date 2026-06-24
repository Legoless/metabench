import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";

export const PROMPT_SNAPSHOT_SCHEMA = "metabench/prompt-snapshot/v1";

export interface PromptSourceConfig {
  type: "github_issue";
  url: string;
  snapshot_file?: string;
}

export interface GithubIssueLocator {
  url: string;
  apiUrl: string;
  owner: string;
  repo: string;
  number: number;
}

export interface GithubIssuePayload {
  number: number;
  title: string;
  state: string;
  user: { login: string };
  labels: Array<string | { name: string }>;
  created_at: string;
  updated_at: string;
  body?: string | null;
  pull_request?: unknown;
}

export type GitHubIssueFetcher = (locator: GithubIssueLocator) => Promise<GithubIssuePayload>;

export interface FilePromptSourceMetadata {
  type: "file";
  path: string;
  digest: string;
}

export interface GithubIssuePromptSourceMetadata {
  type: "github_issue";
  url: string;
  api_url: string;
  owner: string;
  repo: string;
  number: number;
  title: string;
  state: string;
  author: string;
  labels: string[];
  created_at: string;
  updated_at: string;
  digest: string;
  snapshot_file?: string;
}

export type PromptSourceMetadata = FilePromptSourceMetadata | GithubIssuePromptSourceMetadata;

export interface LoadedPrompt {
  text: string;
  digest: string;
  label: string;
  source: PromptSourceMetadata;
}

export interface LoadPromptOptions {
  dir: string;
  promptFile?: string;
  promptSource?: PromptSourceConfig;
  fetchIssue?: GitHubIssueFetcher;
  env?: NodeJS.ProcessEnv;
}

const GithubIssuePayloadSchema = z
  .object({
    number: z.number().int().positive(),
    title: z.string(),
    state: z.string(),
    user: z.object({ login: z.string() }).passthrough(),
    labels: z.array(z.union([z.string(), z.object({ name: z.string() }).passthrough()])),
    created_at: z.string(),
    updated_at: z.string(),
    body: z.string().nullable().optional(),
    pull_request: z.unknown().optional(),
  })
  .passthrough();

const GithubIssueSnapshotSourceSchema = z
  .object({
    type: z.literal("github_issue"),
    url: z.string().min(1),
    api_url: z.string().min(1),
    owner: z.string().min(1),
    repo: z.string().min(1),
    number: z.number().int().positive(),
    title: z.string(),
    state: z.string(),
    author: z.string(),
    labels: z.array(z.string()),
    created_at: z.string(),
    updated_at: z.string(),
    digest: z.string().regex(/^[0-9a-f]{64}$/).optional(),
    snapshot_file: z.string().min(1).optional(),
  })
  .passthrough();

const PromptSnapshotSchema = z.object({
  schema: z.literal(PROMPT_SNAPSHOT_SCHEMA),
  source: GithubIssueSnapshotSourceSchema,
  rendered_prompt: z.string(),
  digest: z.string().regex(/^[0-9a-f]{64}$/),
});

export function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function parseGithubIssueUrl(url: string): GithubIssueLocator {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`Unsupported GitHub issue URL: ${url}`);
  }
  const path = parsed.pathname.replace(/\/+$/, "");
  const match = /^\/([^/]+)\/([^/]+)\/issues\/([1-9][0-9]*)$/.exec(path);
  if (parsed.protocol !== "https:" || parsed.hostname !== "github.com" || !match) {
    throw new Error(
      `Unsupported GitHub issue URL: ${url} (expected https://github.com/{owner}/{repo}/issues/{number})`,
    );
  }
  const owner = decodeURIComponent(match[1]!);
  const repo = decodeURIComponent(match[2]!);
  const number = Number.parseInt(match[3]!, 10);
  return {
    url: `https://github.com/${owner}/${repo}/issues/${number}`,
    apiUrl: `https://api.github.com/repos/${owner}/${repo}/issues/${number}`,
    owner,
    repo,
    number,
  };
}

export async function loadPrompt(options: LoadPromptOptions): Promise<LoadedPrompt> {
  if (options.promptFile) {
    const text = await readFile(join(options.dir, options.promptFile), "utf8");
    const digest = sha256Text(text);
    return {
      text,
      digest,
      label: options.promptFile,
      source: { type: "file", path: options.promptFile, digest },
    };
  }
  if (!options.promptSource) {
    throw new Error("manifest must define exactly one of prompt_file or prompt_source");
  }
  if (options.promptSource.type !== "github_issue") {
    throw new Error(`Unsupported prompt_source type: ${options.promptSource.type}`);
  }
  return loadGithubIssuePrompt(options);
}

export function renderGithubIssuePrompt(
  locator: GithubIssueLocator,
  issue: GithubIssuePayload,
): string {
  const labels = issue.labels.map(labelName).filter((label) => label.length > 0);
  const body = issue.body && issue.body.length > 0 ? issue.body : "(no body)";
  return [
    "# GitHub Issue Task",
    "",
    `- Source: ${locator.url}`,
    `- Repository: ${locator.owner}/${locator.repo}`,
    `- Issue: #${locator.number}`,
    `- Title: ${issue.title}`,
    `- State: ${issue.state}`,
    `- Author: ${issue.user.login}`,
    `- Labels: ${labels.length > 0 ? labels.join(", ") : "(none)"}`,
    `- Created: ${issue.created_at}`,
    `- Updated: ${issue.updated_at}`,
    "",
    "## Issue Body",
    "",
    body,
    "",
  ].join("\n");
}

export async function writePromptSnapshot(path: string, prompt: LoadedPrompt): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(
    path,
    `${JSON.stringify(
      {
        schema: PROMPT_SNAPSHOT_SCHEMA,
        source: prompt.source,
        rendered_prompt: prompt.text,
        digest: prompt.digest,
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
}

async function loadGithubIssuePrompt(options: LoadPromptOptions): Promise<LoadedPrompt> {
  const source = options.promptSource!;
  const locator = parseGithubIssueUrl(source.url);
  if (source.snapshot_file) {
    return loadGithubIssueSnapshot(options.dir, source.snapshot_file, locator);
  }

  const fetchIssue = options.fetchIssue ?? ((l) => fetchGithubIssue(l, options.env ?? process.env));
  let issue: GithubIssuePayload;
  try {
    issue = normalizeIssuePayload(await fetchIssue(locator));
  } catch (err) {
    throw new Error(`Failed to fetch GitHub issue prompt ${locator.url}: ${(err as Error).message}`);
  }
  if (issue.number !== locator.number) {
    throw new Error(
      `GitHub issue payload number mismatch for ${locator.url}: expected ${locator.number}, got ${issue.number}`,
    );
  }
  if (issue.pull_request !== undefined) {
    throw new Error(`GitHub issue prompt ${locator.url} points to a pull request, not an issue`);
  }

  const text = renderGithubIssuePrompt(locator, issue);
  const digest = sha256Text(text);
  const metadata = issueMetadata(locator, issue, digest);
  return {
    text,
    digest,
    label: `prompt_source.github_issue ${locator.url}`,
    source: metadata,
  };
}

async function loadGithubIssueSnapshot(
  dir: string,
  snapshotFile: string,
  locator: GithubIssueLocator,
): Promise<LoadedPrompt> {
  const absPath = join(dir, snapshotFile);
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(absPath, "utf8"));
  } catch (err) {
    throw new Error(`Failed to parse prompt snapshot at ${absPath}: ${(err as Error).message}`);
  }
  const result = PromptSnapshotSchema.safeParse(parsed);
  if (!result.success) {
    const issues = result.error.issues
      .map((i) => `  - ${i.path.join(".") || "<root>"}: ${i.message}`)
      .join("\n");
    throw new Error(`Invalid prompt snapshot at ${absPath}:\n${issues}`);
  }

  const snapshot = result.data;
  const actualDigest = sha256Text(snapshot.rendered_prompt);
  if (actualDigest !== snapshot.digest) {
    throw new Error(
      `prompt snapshot digest mismatch for ${snapshotFile}: expected ${snapshot.digest}, computed ${actualDigest}`,
    );
  }
  if (snapshot.source.digest && snapshot.source.digest !== snapshot.digest) {
    throw new Error(
      `prompt snapshot source.digest mismatch for ${snapshotFile}: ${snapshot.source.digest} != ${snapshot.digest}`,
    );
  }
  assertSnapshotBinding(snapshot.source, locator, snapshotFile);

  const source: GithubIssuePromptSourceMetadata = {
    type: "github_issue",
    url: snapshot.source.url,
    api_url: snapshot.source.api_url,
    owner: snapshot.source.owner,
    repo: snapshot.source.repo,
    number: snapshot.source.number,
    title: snapshot.source.title,
    state: snapshot.source.state,
    author: snapshot.source.author,
    labels: snapshot.source.labels,
    created_at: snapshot.source.created_at,
    updated_at: snapshot.source.updated_at,
    digest: snapshot.digest,
    snapshot_file: snapshotFile,
  };
  return {
    text: snapshot.rendered_prompt,
    digest: snapshot.digest,
    label: `prompt_source.github_issue ${locator.url}`,
    source,
  };
}

async function fetchGithubIssue(
  locator: GithubIssueLocator,
  env: NodeJS.ProcessEnv,
): Promise<GithubIssuePayload> {
  if (typeof globalThis.fetch !== "function") {
    throw new Error("global fetch is unavailable; provide prompt_source.snapshot_file or use Node 20+");
  }
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "User-Agent": "metabench",
  };
  const token = env.GITHUB_TOKEN?.trim();
  if (token) headers.Authorization = `Bearer ${token}`;

  const res = await globalThis.fetch(locator.apiUrl, { headers });
  if (!res.ok) {
    throw new Error(`GitHub API returned ${res.status} ${res.statusText}`);
  }
  return normalizeIssuePayload(await res.json());
}

function normalizeIssuePayload(input: unknown): GithubIssuePayload {
  const result = GithubIssuePayloadSchema.safeParse(input);
  if (!result.success) {
    const issues = result.error.issues
      .map((i) => `${i.path.join(".") || "<root>"}: ${i.message}`)
      .join("; ");
    throw new Error(`GitHub issue payload failed schema validation: ${issues}`);
  }
  return result.data;
}

function issueMetadata(
  locator: GithubIssueLocator,
  issue: GithubIssuePayload,
  digest: string,
): GithubIssuePromptSourceMetadata {
  return {
    type: "github_issue",
    url: locator.url,
    api_url: locator.apiUrl,
    owner: locator.owner,
    repo: locator.repo,
    number: locator.number,
    title: issue.title,
    state: issue.state,
    author: issue.user.login,
    labels: issue.labels.map(labelName).filter((label) => label.length > 0),
    created_at: issue.created_at,
    updated_at: issue.updated_at,
    digest,
  };
}

function assertSnapshotBinding(
  source: z.infer<typeof GithubIssueSnapshotSourceSchema>,
  locator: GithubIssueLocator,
  snapshotFile: string,
): void {
  const checks: Array<[string, string | number, string | number]> = [
    ["url", source.url, locator.url],
    ["api_url", source.api_url, locator.apiUrl],
    ["owner", source.owner, locator.owner],
    ["repo", source.repo, locator.repo],
    ["number", source.number, locator.number],
  ];
  for (const [field, actual, expected] of checks) {
    if (actual !== expected) {
      throw new Error(
        `prompt snapshot source.${field} mismatch for ${snapshotFile}: expected ${expected}, got ${actual}`,
      );
    }
  }
}

function labelName(label: string | { name: string }): string {
  return typeof label === "string" ? label : label.name;
}
