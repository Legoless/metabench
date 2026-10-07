import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp as makeTempDir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  BenchmarkManifestSchema,
  findInstruction,
  loadManifest,
  resolveDockerConfig,
} from "../benchmarks/manifest.js";
import {
  parseGithubIssueUrl,
  renderGithubIssuePrompt,
  sha256Text,
  type GithubIssuePayload,
} from "../benchmarks/prompt.js";

const PROMPT = "# Demo task\n\nWrite the marker file.\n";

// Every temp dir this file creates is removed once its tests finish.
const tempDirs: string[] = [];
async function mkdtemp(prefix: string): Promise<string> {
  const dir = await makeTempDir(prefix);
  tempDirs.push(dir);
  return dir;
}
after(() => Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true }))));

// Build minimal root manifest fields; `overrides` replaces top-level keys.
function makeRootFields(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    language: "swift",
    output: { files: ["build.sh"] },
    judge: { command: "scripts/judge.sh" },
    ...overrides,
  };
}

function makeManifest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    suite: "examples",
    id: "demo",
    title: "Demo benchmark",
    ...makeRootFields(),
    ...overrides,
  };
}

function makeIssuePayload(overrides: Partial<GithubIssuePayload> = {}): GithubIssuePayload {
  return {
    number: 7,
    title: "Fix README typo",
    state: "open",
    user: { login: "octocat" },
    labels: [{ name: "good first issue" }],
    created_at: "2024-01-02T03:04:05Z",
    updated_at: "2024-01-03T04:05:06Z",
    body: "Please fix the spelling in README.md.",
    ...overrides,
  };
}

async function writeIssueSnapshot(
  dir: string,
  url: string,
  payload: GithubIssuePayload = makeIssuePayload(),
  overrides: Record<string, unknown> = {},
): Promise<string> {
  const locator = parseGithubIssueUrl(url);
  const rendered = renderGithubIssuePrompt(locator, payload);
  const digest = sha256Text(rendered);
  const snapshot = {
    schema: "metabench/prompt-snapshot/v1",
    source: {
      type: "github_issue",
      url: locator.url,
      api_url: locator.apiUrl,
      owner: locator.owner,
      repo: locator.repo,
      number: locator.number,
      title: payload.title,
      state: payload.state,
      author: payload.user.login,
      labels: payload.labels.map((label) => (typeof label === "string" ? label : label.name)),
      created_at: payload.created_at,
      updated_at: payload.updated_at,
      digest,
    },
    rendered_prompt: rendered,
    digest,
    ...overrides,
  };
  await writeFile(join(dir, "issue-snapshot.json"), JSON.stringify(snapshot), "utf8");
  return "issue-snapshot.json";
}

// Write benchmark.json (raw string, so invalid JSON is testable) plus prompt.md
// into a fresh tempdir; returns the manifest path loadManifest expects.
async function writeBenchmark(
  rawManifest: string,
  { withPrompt = true }: { withPrompt?: boolean } = {},
): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "metabench-manifest-"));
  const manifestPath = join(dir, "benchmark.json");
  await writeFile(manifestPath, rawManifest, "utf8");
  if (withPrompt) await writeFile(join(dir, "prompt.md"), PROMPT, "utf8");
  return manifestPath;
}

test("minimal manifest with a custom judge command loads and applies defaults", async () => {
  const manifestPath = await writeBenchmark(JSON.stringify(makeManifest()));
  const loaded = await loadManifest(manifestPath);

  assert.equal(loaded.manifestPath, manifestPath);
  assert.equal(loaded.dir, dirname(manifestPath));
  assert.equal(loaded.promptPath, join(loaded.dir, "prompt.md"));
  assert.equal(loaded.prompt, PROMPT);
  assert.equal(loaded.promptArtifact.digest, sha256Text(PROMPT));
  assert.deepEqual(loaded.promptArtifact.source, {
    type: "file",
    path: "prompt.md",
    digest: sha256Text(PROMPT),
  });

  assert.equal(loaded.manifest.docker, undefined);

  assert.equal(loaded.manifest.id, "demo");
  assert.equal(loaded.manifest.prompt, "prompt.md");
  assert.deepEqual(loaded.manifest.workspace, { type: "filesystem", path: "workspace" });

  const instruction = findInstruction(loaded.manifest);
  assert.equal(instruction.enabled, true, "instruction.enabled must default to true");
  assert.deepEqual(instruction.output, { files: ["build.sh"], includeWorkspace: false });
  assert.equal(instruction.judge.command, "scripts/judge.sh");
  assert.equal(instruction.judge.sandbox, true, "judge.sandbox must default to true");
});

test("suite is optional and defaults to the parent directory name", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-suite-"));
  const taskDir = join(root, "mysuite", "sha256-node");
  await mkdir(taskDir, { recursive: true });
  const manifestPath = join(taskDir, "benchmark.json");
  const withoutSuite = makeManifest();
  delete withoutSuite.suite;
  await writeFile(manifestPath, JSON.stringify(withoutSuite), "utf8");
  await writeFile(join(taskDir, "prompt.md"), PROMPT, "utf8");

  const loaded = await loadManifest(manifestPath);
  assert.equal(loaded.manifest.suite, "mysuite", "omitted suite defaults to the parent directory name");
});

test("manifest defaults judge to judge/run.sh", async () => {
  for (const judge of [undefined, {}]) {
    const manifestPath = await writeBenchmark(JSON.stringify(makeManifest({ judge })));
    const loaded = await loadManifest(manifestPath);
    const instruction = findInstruction(loaded.manifest);

    assert.equal(instruction.judge.command, "judge/run.sh");
    assert.equal(instruction.judge.sandbox, true);
  }
});

test("prompt_source github_issue loads from snapshot without fetching", async () => {
  const manifestPath = await writeBenchmark(
    JSON.stringify(
      makeManifest({        prompt_source: {
          type: "github_issue",
          url: "https://github.com/acme/widgets/issues/7",
          snapshot_file: "issue-snapshot.json",
        },
      }),
    ),
    { withPrompt: false },
  );
  const dir = dirname(manifestPath);
  await writeIssueSnapshot(dir, "https://github.com/acme/widgets/issues/7");

  const loaded = await loadManifest(manifestPath, {
    fetchIssue: async () => {
      throw new Error("snapshot should not fetch");
    },
  });

  assert.equal(loaded.promptPath, undefined);
  assert.match(loaded.prompt, /^# GitHub Issue Task/);
  assert.match(loaded.prompt, /- Repository: acme\/widgets/);
  assert.match(loaded.prompt, /Please fix the spelling in README\.md\./);
  assert.equal(loaded.promptArtifact.source.type, "github_issue");
  if (loaded.promptArtifact.source.type === "github_issue") {
    assert.equal(loaded.promptArtifact.source.snapshot_file, "issue-snapshot.json");
    assert.equal(loaded.promptArtifact.source.owner, "acme");
    assert.equal(loaded.promptArtifact.source.number, 7);
  }
});

test("prompt_source github_issue can load from an injected live fetcher", async () => {
  const manifestPath = await writeBenchmark(
    JSON.stringify(
      makeManifest({        prompt_source: {
          type: "github_issue",
          url: "https://github.com/acme/widgets/issues/7",
        },
      }),
    ),
    { withPrompt: false },
  );

  const loaded = await loadManifest(manifestPath, {
    fetchIssue: async (locator) => {
      assert.equal(locator.apiUrl, "https://api.github.com/repos/acme/widgets/issues/7");
      return makeIssuePayload({ labels: [] });
    },
  });

  assert.match(loaded.prompt, /- Labels: \(none\)/);
  assert.equal(loaded.promptArtifact.digest, sha256Text(loaded.prompt));
  assert.equal(loaded.promptArtifact.source.type, "github_issue");
});

test("manifest rejects both prompt and prompt_source", async () => {
  const manifestPath = await writeBenchmark(
    JSON.stringify(
      makeManifest({
        prompt: "prompt.md",
        prompt_source: {
          type: "github_issue",
          url: "https://github.com/acme/widgets/issues/7",
        },
      }),
    ),
  );
  await assert.rejects(
    () => loadManifest(manifestPath),
    /manifest must not define both prompt and prompt_source/,
  );
});

test("manifest defaults prompt to prompt.md", async () => {
  const manifestPath = await writeBenchmark(
    JSON.stringify(makeManifest()),
  );
  const loaded = await loadManifest(manifestPath);
  assert.equal(loaded.manifest.prompt, "prompt.md");
  assert.equal(loaded.promptPath, join(loaded.dir, "prompt.md"));
});

test("manifest normalizes every benchmark-relative path", () => {
  const manifest = BenchmarkManifestSchema.parse(
    makeManifest({
      prompt: "./prompts//task.md",
      workspace: { path: "./starter//workspace" },
      docker: { dockerfile: "./docker//Dockerfile" },
      output: { files: ["./Sources//Solution.swift"] },
    }),
  );

  assert.equal(manifest.prompt, "prompts/task.md");
  assert.deepEqual(manifest.workspace, { type: "filesystem", path: "starter/workspace" });
  assert.equal(manifest.docker?.dockerfile, "docker/Dockerfile");
  assert.deepEqual(manifest.output.files, ["Sources/Solution.swift"]);

  const issueManifest = BenchmarkManifestSchema.parse(
    makeManifest({
      prompt_source: {
        type: "github_issue",
        url: "https://github.com/acme/widgets/issues/7",
        snapshot_file: "./snapshots//issue.json",
      },
    }),
  );
  assert.equal(issueManifest.prompt_source?.snapshot_file, "snapshots/issue.json");
});

test("manifest accepts a relative docker build context and rejects an absolute one", () => {
  const parsed = BenchmarkManifestSchema.parse(
    makeManifest({ docker: { build_contexts: { base: "../../../base" } } }),
  );
  assert.equal(parsed.docker?.build_contexts?.base, "../../../base");

  const absolute = BenchmarkManifestSchema.safeParse(
    makeManifest({ docker: { build_contexts: { base: "/opt/base" } } }),
  );
  assert.equal(absolute.success, false);
});

test("manifest rejects traversal in every benchmark-relative path", () => {
  const cases: Array<{ label: string; manifest: Record<string, unknown>; path: string }> = [
    { label: "prompt", manifest: makeManifest({ prompt: "../outside.md" }), path: "prompt" },
    {
      label: "prompt_source.snapshot_file",
      manifest: makeManifest({
        prompt_source: {
          type: "github_issue",
          url: "https://github.com/acme/widgets/issues/7",
          snapshot_file: "../outside.json",
        },
      }),
      path: "prompt_source.snapshot_file",
    },
    {
      label: "workspace.path",
      manifest: makeManifest({ workspace: { path: "../outside" } }),
      path: "workspace.path",
    },
    {
      label: "docker.dockerfile",
      manifest: makeManifest({ docker: { dockerfile: "../Dockerfile" } }),
      path: "docker.dockerfile",
    },
    {
      label: "output.files",
      manifest: makeManifest({ output: { files: ["../outside.ts"] } }),
      path: "output.files.0",
    },
  ];

  for (const entry of cases) {
    const result = BenchmarkManifestSchema.safeParse(entry.manifest);
    assert.equal(result.success, false, `${entry.label} should reject traversal`);
    if (!result.success) {
      assert.ok(
        result.error.issues.some(
          (issue) => issue.path.join(".") === entry.path && issue.message.includes("'..' segments"),
        ),
        `${entry.label} should report the rejected path`,
      );
    }
  }
});

test("prompt_source rejects unsupported GitHub URL shapes", async () => {
  const manifestPath = await writeBenchmark(
    JSON.stringify(
      makeManifest({        prompt_source: {
          type: "github_issue",
          url: "https://github.com/acme/widgets/pull/7",
        },
      }),
    ),
    { withPrompt: false },
  );
  await assert.rejects(() => loadManifest(manifestPath), /Unsupported GitHub issue URL/);
});

test("prompt_source reports live fetch failures clearly", async () => {
  const manifestPath = await writeBenchmark(
    JSON.stringify(
      makeManifest({        prompt_source: {
          type: "github_issue",
          url: "https://github.com/acme/widgets/issues/7",
        },
      }),
    ),
    { withPrompt: false },
  );
  await assert.rejects(
    () => loadManifest(manifestPath, { fetchIssue: async () => { throw new Error("rate limited"); } }),
    /Failed to fetch GitHub issue prompt https:\/\/github\.com\/acme\/widgets\/issues\/7: rate limited/,
  );
});

test("prompt_source rejects GitHub pull request payloads", async () => {
  const manifestPath = await writeBenchmark(
    JSON.stringify(
      makeManifest({        prompt_source: {
          type: "github_issue",
          url: "https://github.com/acme/widgets/issues/7",
        },
      }),
    ),
    { withPrompt: false },
  );
  await assert.rejects(
    () =>
      loadManifest(manifestPath, {
        fetchIssue: async () => makeIssuePayload({ pull_request: { url: "https://api.github.com/pr" } }),
      }),
    /points to a pull request/,
  );
});

test("prompt_source rejects snapshot digest mismatch", async () => {
  const manifestPath = await writeBenchmark(
    JSON.stringify(
      makeManifest({        prompt_source: {
          type: "github_issue",
          url: "https://github.com/acme/widgets/issues/7",
          snapshot_file: "issue-snapshot.json",
        },
      }),
    ),
    { withPrompt: false },
  );
  const dir = dirname(manifestPath);
  await writeIssueSnapshot(dir, "https://github.com/acme/widgets/issues/7", makeIssuePayload(), {
    digest: "0".repeat(64),
  });
  await assert.rejects(() => loadManifest(manifestPath), /prompt snapshot digest mismatch/);
});

test("prompt_source rejects snapshot source binding mismatch", async () => {
  const manifestPath = await writeBenchmark(
    JSON.stringify(
      makeManifest({        prompt_source: {
          type: "github_issue",
          url: "https://github.com/acme/widgets/issues/7",
          snapshot_file: "issue-snapshot.json",
        },
      }),
    ),
    { withPrompt: false },
  );
  const dir = dirname(manifestPath);
  await writeIssueSnapshot(dir, "https://github.com/acme/widgets/issues/8", makeIssuePayload({ number: 8 }));
  await assert.rejects(() => loadManifest(manifestPath), /prompt snapshot source\.url mismatch/);
});

test("manifest with empty judge.command rejects", async () => {
  const manifestPath = await writeBenchmark(
    JSON.stringify(makeManifest({ judge: { command: "" } })),
  );
  await assert.rejects(
    () => loadManifest(manifestPath),
    /judge\.command/,
    "an explicitly empty judge.command must reject with the offending path",
  );
});

test("manifest with empty output.files and includeWorkspace false rejects", async () => {
  const manifestPath = await writeBenchmark(
    JSON.stringify(makeManifest({ output: { files: [] } })),
  );
  await assert.rejects(
    () => loadManifest(manifestPath),
    /output must list at least one file, or set includeWorkspace/,
  );
});

test("manifest accepts an empty output.files when includeWorkspace is true", async () => {
  const manifestPath = await writeBenchmark(
    JSON.stringify(makeManifest({ output: { files: [], includeWorkspace: true } })),
  );
  const loaded = await loadManifest(manifestPath);
  const instruction = findInstruction(loaded.manifest);
  assert.deepEqual(instruction.output, { files: [], includeWorkspace: true });
});

test("agent.timeout override loads", async () => {
  const manifestPath = await writeBenchmark(
    JSON.stringify(makeManifest({ agent: { timeout: 900 } })),
  );
  const loaded = await loadManifest(manifestPath);
  assert.equal(findInstruction(loaded.manifest).agent?.timeout, 900);
});

test("agent.timeout rejects negative and zero values", async () => {
  for (const timeout of [-5, 0]) {
    const manifestPath = await writeBenchmark(
      JSON.stringify(makeManifest({ agent: { timeout } })),
    );
    await assert.rejects(() => loadManifest(manifestPath), /agent\.timeout/);
  }
});

test("judge.timeout override loads", async () => {
  const manifestPath = await writeBenchmark(
    JSON.stringify(makeManifest({ judge: { timeout: 60 } })),
  );
  const loaded = await loadManifest(manifestPath);
  const instruction = findInstruction(loaded.manifest);
  assert.equal(instruction.judge.timeout, 60);
});

test("judge.timeout rejects negative and zero values", async () => {
  const negativePath = await writeBenchmark(
    JSON.stringify(makeManifest({ judge: { timeout: -5 } })),
  );
  await assert.rejects(
    () => loadManifest(negativePath),
    /judge\.timeout/,
    "negative timeout must reject with the offending path",
  );

  const zeroPath = await writeBenchmark(
    JSON.stringify(makeManifest({ judge: { timeout: 0 } })),
  );
  await assert.rejects(
    () => loadManifest(zeroPath),
    /judge\.timeout/,
    "zero timeout must reject with the offending path",
  );
});

test("manifest rejects timeout values above the Node timer ceiling", async () => {
  for (const [field, override] of [
    ["agent", { agent: { timeout: 2_147_484 } }],
    ["judge", { judge: { timeout: 2_147_484 } }],
  ] as const) {
    const manifestPath = await writeBenchmark(JSON.stringify(makeManifest(override)));
    await assert.rejects(
      () => loadManifest(manifestPath),
      new RegExp(`${field}\\.timeout: Number must be less than or equal to 2147483`),
    );
  }
});

test("git workspace loads and defaults history to strip", async () => {
  const manifestPath = await writeBenchmark(
    JSON.stringify(
      makeManifest({
        workspace: {
          type: "git",
          source: "https://example.com/acme/widget.git",
          ref: "v1.4.0",
        },
      }),
    ),
  );
  const loaded = await loadManifest(manifestPath);
  const instruction = findInstruction(loaded.manifest);
  assert.equal(instruction.workspace.type, "git");
  if (instruction.workspace.type === "git") {
    assert.equal(instruction.workspace.source, "https://example.com/acme/widget.git");
    assert.equal(instruction.workspace.ref, "v1.4.0");
    assert.equal(instruction.workspace.history, "strip", "history must default to strip");
  }
});

test("git workspace accepts squash and keep history policies", async () => {
  for (const history of ["squash", "keep"] as const) {
    const manifestPath = await writeBenchmark(
      JSON.stringify(
        makeManifest({
          workspace: { type: "git", source: "./vendor/widget", history },
        }),
      ),
    );
    const loaded = await loadManifest(manifestPath);
    const instruction = findInstruction(loaded.manifest);
    assert.equal(instruction.workspace.type, "git");
    if (instruction.workspace.type === "git") assert.equal(instruction.workspace.history, history);
  }
});

test("filesystem workspace type defaults when type is omitted", async () => {
  const manifestPath = await writeBenchmark(
    JSON.stringify(
      makeManifest({
        workspace: { path: "starter" },
      }),
    ),
  );
  const loaded = await loadManifest(manifestPath);
  assert.deepEqual(findInstruction(loaded.manifest).workspace, { type: "filesystem", path: "starter" });
});

test("workspace defaults to filesystem workspace directory", async () => {
  const manifestPath = await writeBenchmark(JSON.stringify(makeManifest()));
  const loaded = await loadManifest(manifestPath);
  assert.deepEqual(findInstruction(loaded.manifest).workspace, { type: "filesystem", path: "workspace" });
});

test("git workspace rejects an unknown history policy", async () => {
  const manifestPath = await writeBenchmark(
    JSON.stringify(
      makeManifest({
        workspace: { type: "git", source: "./vendor/widget", history: "rewrite" },
      }),
    ),
  );
  await assert.rejects(() => loadManifest(manifestPath), /workspace\.history/);
});

test("legacy workspace fields reject instead of being ignored", async () => {
  for (const field of ["workspace_template", "workspace_repo"]) {
    const manifestPath = await writeBenchmark(
      JSON.stringify(
        makeManifest({
          [field]: field === "workspace_template" ? "workspace" : { source: "./vendor/widget" },
        }),
      ),
    );
    await assert.rejects(() => loadManifest(manifestPath), new RegExp(field));
  }
});

test("invalid JSON rejects with Failed to parse JSON", async () => {
  const manifestPath = await writeBenchmark("{ this is not json !!!");
  await assert.rejects(() => loadManifest(manifestPath), /Failed to parse JSON/);
});

test("missing prompt file rejects", async () => {
  const manifestPath = await writeBenchmark(JSON.stringify(makeManifest()), {
    withPrompt: false,
  });
  await assert.rejects(() => loadManifest(manifestPath), /ENOENT/);
});

test("findInstruction returns the root benchmark execution config", async () => {
  const manifestPath = await writeBenchmark(JSON.stringify(makeManifest({ id: "demo", language: "swift" })));
  const { manifest } = await loadManifest(manifestPath);

  assert.equal(findInstruction(manifest).id, "swift");
  assert.equal(findInstruction(manifest, "swift").id, "swift");
  assert.equal(findInstruction(manifest, "demo").id, "swift");

  assert.throws(() => findInstruction(manifest, "nope"), /Instruction "nope" not found/);
});

test("resolveDockerConfig uses root docker config", async () => {
  const manifestPath = await writeBenchmark(
    JSON.stringify(
      makeManifest({
        docker: { image: "metabench-manifest-image:latest" },
      }),
    ),
  );
  const { manifest } = await loadManifest(manifestPath);
  assert.equal(resolveDockerConfig(manifest, findInstruction(manifest))?.image, "metabench-manifest-image:latest");
});

test("docker.image must stay in Metabench's own image namespace", () => {
  // Metabench tags and (under --cleanup full) force-removes this image, so a
  // foreign tag such as the proxy's node:22-slim must never be accepted.
  for (const image of ["node:22-slim", "manifest-image:latest"]) {
    assert.throws(
      () => BenchmarkManifestSchema.parse(makeManifest({ docker: { image } })),
      /docker\.image must start with 'metabench-'/,
    );
  }
});

test("workspace.ref must not look like a git option", () => {
  const git = { type: "git", source: "https://example.com/acme/widgets.git" };
  assert.throws(
    () => BenchmarkManifestSchema.parse(makeManifest({ workspace: { ...git, ref: "--upload-pack=touch /tmp/x" } })),
    /workspace\.ref must not start with '-'/,
  );
  const ok = BenchmarkManifestSchema.parse(makeManifest({ workspace: { ...git, ref: "v1.2.3" } }));
  assert.equal(ok.workspace.type === "git" ? ok.workspace.ref : undefined, "v1.2.3");
});

test("docker.prepare keeps workspace plumbing out of benchmark Dockerfiles", async () => {
  const prepare = "swift package resolve --scratch-path /tmp/swiftpm-build";
  const manifestPath = await writeBenchmark(
    JSON.stringify(
      makeManifest({
        docker: { prepare },
      }),
    ),
  );
  const { manifest } = await loadManifest(manifestPath);

  assert.equal(resolveDockerConfig(manifest, findInstruction(manifest)).prepare, prepare);
});

test("docker.prepare rejects git workspaces that do not exist at image-build time", async () => {
  const manifestPath = await writeBenchmark(
    JSON.stringify(
      makeManifest({
        workspace: {
          type: "git",
          source: "https://github.com/acme/widgets.git",
        },
        docker: { prepare: "npm ci" },
      }),
    ),
  );

  await assert.rejects(
    () => loadManifest(manifestPath),
    /docker\.prepare requires a filesystem workspace/,
  );
});

test("docker.run_args rejects container lifecycle and identity overrides", async () => {
  for (const runArg of [
    "--rm",
    "--rm=true",
    "--name",
    "--name=shadow",
    "-d",
    "-d=false",
    "-itd",
    "-dit",
    "-Pd",
    "--detach",
    "--detach=true",
    "--cidfile",
    "--cidfile=/tmp/container.id",
    "--restart",
    "--restart=on-failure",
  ]) {
    const manifestPath = await writeBenchmark(
      JSON.stringify(makeManifest({ docker: { run_args: [runArg] } })),
    );
    await assert.rejects(
      () => loadManifest(manifestPath),
      /docker\.run_args\.0: docker\.run_args must not override Metabench container lifecycle or identity/,
    );
  }
});

test("docker.run_args accepts d in value-taking short option payloads", async () => {
  const runArgs = ["-w=/data", "-e=MODE=prod", "-v=/host/data:/data"];
  const manifestPath = await writeBenchmark(
    JSON.stringify(makeManifest({ docker: { run_args: runArgs } })),
  );
  const { manifest } = await loadManifest(manifestPath);

  assert.deepEqual(resolveDockerConfig(manifest, findInstruction(manifest)).run_args, runArgs);
});

test("resolveDockerConfig defaults docker on when neither level defines docker", async () => {
  const manifestPath = await writeBenchmark(JSON.stringify(makeManifest()));
  const { manifest } = await loadManifest(manifestPath);
  assert.deepEqual(resolveDockerConfig(manifest, findInstruction(manifest)), {
    dockerfile: "Dockerfile",
    run_args: [],
    mounts: [],
  });
});
