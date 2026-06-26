import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { findInstruction, loadManifest, resolveDockerConfig } from "../benchmarks/manifest.js";
import {
  parseGithubIssueUrl,
  renderGithubIssuePrompt,
  sha256Text,
  type GithubIssuePayload,
} from "../benchmarks/prompt.js";

const PROMPT = "# Demo task\n\nWrite the marker file.\n";

// Build a minimal valid instruction; `overrides` replaces top-level keys (a key set to
// undefined is dropped by JSON.stringify, which is how tests omit optional fields).
function makeInstruction(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "swift",
    language: "swift",
    workspace_template: "workspace",
    expectedOutputs: ["build.sh"],
    respond_command: "scripts/respond.sh",
    judge_command: "scripts/judge.sh",
    ...overrides,
  };
}

function makeManifest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: "metabench/benchmark/v1",
    suite: "examples",
    task: "demo",
    title: "Demo benchmark",
    prompt_file: "prompt.md",
    instructions: [makeInstruction()],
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

test("minimal manifest with respond/judge loads and applies defaults", async () => {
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

  // Defaults: budgets.wall_clock_seconds 1800, docker absent is fine.
  assert.equal(loaded.manifest.budgets.wall_clock_seconds, 1800);
  assert.equal(loaded.manifest.docker, undefined);

  const instruction = loaded.manifest.instructions[0]!;
  assert.equal(instruction.enabled, true, "instruction.enabled must default to true");
  assert.equal(instruction.respond_command, "scripts/respond.sh");
  assert.equal(instruction.judge_command, "scripts/judge.sh");
  assert.equal(instruction.runCommand, undefined);
  assert.deepEqual(instruction.answer_masks, []);
  assert.deepEqual(instruction.reference, {}, "reference defaults to an empty object");
});

test("prompt_source github_issue loads from snapshot without fetching", async () => {
  const manifestPath = await writeBenchmark(
    JSON.stringify(
      makeManifest({
        prompt_file: undefined,
        prompt_source: {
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
      makeManifest({
        prompt_file: undefined,
        prompt_source: {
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

test("manifest rejects both prompt_file and prompt_source", async () => {
  const manifestPath = await writeBenchmark(
    JSON.stringify(
      makeManifest({
        prompt_source: {
          type: "github_issue",
          url: "https://github.com/acme/widgets/issues/7",
        },
      }),
    ),
  );
  await assert.rejects(
    () => loadManifest(manifestPath),
    /manifest must define exactly one of prompt_file or prompt_source/,
  );
});

test("manifest rejects neither prompt_file nor prompt_source", async () => {
  const manifestPath = await writeBenchmark(
    JSON.stringify(makeManifest({ prompt_file: undefined })),
    { withPrompt: false },
  );
  await assert.rejects(
    () => loadManifest(manifestPath),
    /manifest must define exactly one of prompt_file or prompt_source/,
  );
});

test("prompt_source rejects unsupported GitHub URL shapes", async () => {
  const manifestPath = await writeBenchmark(
    JSON.stringify(
      makeManifest({
        prompt_file: undefined,
        prompt_source: {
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
      makeManifest({
        prompt_file: undefined,
        prompt_source: {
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
      makeManifest({
        prompt_file: undefined,
        prompt_source: {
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
      makeManifest({
        prompt_file: undefined,
        prompt_source: {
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
      makeManifest({
        prompt_file: undefined,
        prompt_source: {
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

test("instruction with respond_command + judge_command and no runCommand loads", async () => {
  const manifestPath = await writeBenchmark(
    JSON.stringify(
      makeManifest({
        instructions: [
          makeInstruction({
            runCommand: undefined,
            respond_command: "scripts/respond.sh",
            judge_command: "scripts/judge.sh",
          }),
        ],
      }),
    ),
  );
  const loaded = await loadManifest(manifestPath);
  const instruction = loaded.manifest.instructions[0]!;
  assert.equal(instruction.runCommand, undefined);
  assert.equal(instruction.respond_command, "scripts/respond.sh");
  assert.equal(instruction.judge_command, "scripts/judge.sh");
});

test("instruction accepts explicit answer masks", async () => {
  const manifestPath = await writeBenchmark(
    JSON.stringify(
      makeManifest({
        instructions: [
          makeInstruction({
            answer_masks: ["judge/expected.json", "judge/reference-output"],
          }),
        ],
      }),
    ),
  );
  const loaded = await loadManifest(manifestPath);
  assert.deepEqual(loaded.manifest.instructions[0]!.answer_masks, [
    "judge/expected.json",
    "judge/reference-output",
  ]);
});

test("instruction rejects answer masks that escape the benchmark", async () => {
  for (const answerMask of [
    "/tmp/answer.json",
    "../answer.json",
    "judge/../../workspace/answer.json",
    "C:/answer.json",
    "judge\\expected.json",
  ]) {
    const manifestPath = await writeBenchmark(
      JSON.stringify(
        makeManifest({
          instructions: [
            makeInstruction({
              answer_masks: [answerMask],
            }),
          ],
        }),
      ),
    );
    await assert.rejects(
      () => loadManifest(manifestPath),
      /answer_masks\.0: path must be relative and inside the benchmark/,
    );
  }
});

test("instruction rejects runCommand", async () => {
  const manifestPath = await writeBenchmark(
    JSON.stringify(makeManifest({ instructions: [makeInstruction({ runCommand: "scripts/test.sh" })] })),
  );
  await assert.rejects(
    () => loadManifest(manifestPath),
    /runCommand is no longer supported; use respond_command and judge_command/,
  );
});

test("instruction without respond/judge pair rejects", async () => {
  const manifestPath = await writeBenchmark(
    JSON.stringify(
      makeManifest({
        instructions: [
          makeInstruction({
            respond_command: undefined,
            judge_command: undefined,
          }),
        ],
      }),
    ),
  );
  await assert.rejects(
    () => loadManifest(manifestPath),
    /instruction must define both respond_command and judge_command/,
  );
});

test("instruction with oracle_command and respond/judge pair loads", async () => {
  const manifestPath = await writeBenchmark(
    JSON.stringify(
      makeManifest({
        instructions: [
          makeInstruction({
            reference: {
              oracle_command: "scripts/oracle.sh",
            },
          }),
        ],
      }),
    ),
  );
  const loaded = await loadManifest(manifestPath);
  assert.equal(loaded.manifest.instructions[0]!.reference.oracle_command, "scripts/oracle.sh");
});

test("timeouts_seconds partial override loads", async () => {
  const manifestPath = await writeBenchmark(
    JSON.stringify(makeManifest({ instructions: [makeInstruction({ timeouts_seconds: { judge: 60 } })] })),
  );
  const loaded = await loadManifest(manifestPath);
  const instruction = loaded.manifest.instructions[0]!;
  assert.deepEqual(instruction.timeouts_seconds, { judge: 60 });
});

test("timeouts_seconds rejects negative and zero values", async () => {
  const negativePath = await writeBenchmark(
    JSON.stringify(makeManifest({ instructions: [makeInstruction({ timeouts_seconds: { judge: -5 } })] })),
  );
  await assert.rejects(
    () => loadManifest(negativePath),
    /instructions\.0\.timeouts_seconds\.judge/,
    "negative timeout must reject with the offending path",
  );

  const zeroPath = await writeBenchmark(
    JSON.stringify(makeManifest({ instructions: [makeInstruction({ timeouts_seconds: { respond: 0 } })] })),
  );
  await assert.rejects(
    () => loadManifest(zeroPath),
    /instructions\.0\.timeouts_seconds\.respond/,
    "zero timeout must reject with the offending path",
  );
});

test("workspace_repo loads and defaults history to strip", async () => {
  const manifestPath = await writeBenchmark(
    JSON.stringify(
      makeManifest({
        instructions: [
          makeInstruction({
            workspace_repo: { source: "https://example.com/acme/widget.git", ref: "v1.4.0" },
          }),
        ],
      }),
    ),
  );
  const loaded = await loadManifest(manifestPath);
  const instruction = loaded.manifest.instructions[0]!;
  assert.equal(instruction.workspace_repo?.source, "https://example.com/acme/widget.git");
  assert.equal(instruction.workspace_repo?.ref, "v1.4.0");
  assert.equal(instruction.workspace_repo?.history, "strip", "history must default to strip");
  // workspace_template is still honored when present (overlay base stays the repo).
  assert.equal(instruction.workspace_template, "workspace");
});

test("workspace_repo accepts squash and keep history policies", async () => {
  for (const history of ["squash", "keep"] as const) {
    const manifestPath = await writeBenchmark(
      JSON.stringify(
        makeManifest({
          instructions: [makeInstruction({ workspace_repo: { source: "./vendor/widget", history } })],
        }),
      ),
    );
    const loaded = await loadManifest(manifestPath);
    assert.equal(loaded.manifest.instructions[0]!.workspace_repo?.history, history);
  }
});

test("workspace_template optional when workspace_repo is present", async () => {
  const manifestPath = await writeBenchmark(
    JSON.stringify(
      makeManifest({
        instructions: [
          makeInstruction({ workspace_template: undefined, workspace_repo: { source: "./vendor/widget" } }),
        ],
      }),
    ),
  );
  const loaded = await loadManifest(manifestPath);
  const instruction = loaded.manifest.instructions[0]!;
  assert.equal(instruction.workspace_template, undefined);
  assert.equal(instruction.workspace_repo?.source, "./vendor/widget");
});

test("instruction with neither workspace_template nor workspace_repo rejects", async () => {
  const manifestPath = await writeBenchmark(
    JSON.stringify(makeManifest({ instructions: [makeInstruction({ workspace_template: undefined })] })),
  );
  await assert.rejects(
    () => loadManifest(manifestPath),
    /instruction must define workspace_template, workspace_repo, or both/,
  );
});

test("workspace_repo rejects an unknown history policy", async () => {
  const manifestPath = await writeBenchmark(
    JSON.stringify(
      makeManifest({
        instructions: [makeInstruction({ workspace_repo: { source: "./vendor/widget", history: "rewrite" } })],
      }),
    ),
  );
  await assert.rejects(() => loadManifest(manifestPath), /workspace_repo\.history/);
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

test("findInstruction returns first enabled instruction and supports named lookup", async () => {
  const manifestPath = await writeBenchmark(
    JSON.stringify(
      makeManifest({
        instructions: [
          makeInstruction({ id: "disabled-first", enabled: false }),
          makeInstruction({ id: "first-enabled" }),
          makeInstruction({ id: "second-enabled" }),
        ],
      }),
    ),
  );
  const { manifest } = await loadManifest(manifestPath);

  assert.equal(findInstruction(manifest).id, "first-enabled", "must skip disabled instructions");
  assert.equal(findInstruction(manifest, "second-enabled").id, "second-enabled");

  assert.throws(() => findInstruction(manifest, "nope"), /Instruction "nope" not found/);
  assert.throws(
    () => findInstruction(manifest, "disabled-first"),
    /Instruction "disabled-first" not found/,
    "disabled instructions must not be reachable by name",
  );
});

test("findInstruction throws when every instruction is disabled", async () => {
  const manifestPath = await writeBenchmark(
    JSON.stringify(makeManifest({ instructions: [makeInstruction({ enabled: false })] })),
  );
  const { manifest } = await loadManifest(manifestPath);
  assert.throws(() => findInstruction(manifest), /No enabled instructions/);
});

test("resolveDockerConfig prefers instruction.docker over manifest.docker", async () => {
  const manifestPath = await writeBenchmark(
    JSON.stringify(
      makeManifest({
        docker: { image: "manifest-image:latest" },
        instructions: [
          makeInstruction({ id: "with-docker", docker: { image: "instruction-image:latest" } }),
          makeInstruction({ id: "without-docker" }),
        ],
      }),
    ),
  );
  const { manifest } = await loadManifest(manifestPath);

  const withDocker = findInstruction(manifest, "with-docker");
  assert.equal(resolveDockerConfig(manifest, withDocker)?.image, "instruction-image:latest");

  const withoutDocker = findInstruction(manifest, "without-docker");
  assert.equal(
    resolveDockerConfig(manifest, withoutDocker)?.image,
    "manifest-image:latest",
    "instruction without docker must fall back to the manifest-level config",
  );
});

test("resolveDockerConfig defaults docker on when neither level defines docker", async () => {
  const manifestPath = await writeBenchmark(JSON.stringify(makeManifest()));
  const { manifest } = await loadManifest(manifestPath);
  assert.deepEqual(resolveDockerConfig(manifest, findInstruction(manifest)), {
    enabled: true,
    dockerfile: "Dockerfile",
    run_args: [],
    mounts: [],
  });
});

test("manifest rejects docker.enabled=false", async () => {
  const manifestPath = await writeBenchmark(JSON.stringify(makeManifest({ docker: { enabled: false } })));
  await assert.rejects(
    () => loadManifest(manifestPath),
    /docker\.enabled.*benchmark stages always run in Docker/,
  );
});
