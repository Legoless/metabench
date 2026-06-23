import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { findTrack, loadManifest, resolveDockerConfig } from "../benchmarks/manifest.js";

const PROMPT = "# Demo task\n\nWrite the marker file. metabench/completion/v1\n";

// Build a minimal valid track; `overrides` replaces top-level keys (a key set to
// undefined is dropped by JSON.stringify, which is how tests omit test_command).
function makeTrack(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "swift",
    language: "swift",
    workspace_template: "workspace",
    agent_must_produce: ["build.sh"],
    test_command: "scripts/test.sh",
    perf_command: "scripts/perf.sh",
    reference: { perf_command: "scripts/reference-perf.sh" },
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
    tracks: [makeTrack()],
    ...overrides,
  };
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

test("minimal manifest with test_command loads and applies defaults", async () => {
  const manifestPath = await writeBenchmark(JSON.stringify(makeManifest()));
  const loaded = await loadManifest(manifestPath);

  assert.equal(loaded.manifestPath, manifestPath);
  assert.equal(loaded.dir, dirname(manifestPath));
  assert.equal(loaded.promptPath, join(loaded.dir, "prompt.md"));
  assert.equal(loaded.prompt, PROMPT);

  // Defaults: budgets.wall_clock_seconds 1800, docker absent is fine.
  assert.equal(loaded.manifest.budgets.wall_clock_seconds, 1800);
  assert.equal(loaded.manifest.docker, undefined);

  const track = loaded.manifest.tracks[0]!;
  assert.equal(track.enabled, true, "track.enabled must default to true");
  assert.equal(track.test_command, "scripts/test.sh");
  assert.equal(
    track.reference.perf_cache_ttl_seconds,
    86400,
    "reference cache TTL must default to 86400",
  );
});

test("track with respond_command + judge_command and no test_command loads", async () => {
  const manifestPath = await writeBenchmark(
    JSON.stringify(
      makeManifest({
        tracks: [
          makeTrack({
            test_command: undefined,
            respond_command: "scripts/respond.sh",
            judge_command: "scripts/judge.sh",
          }),
        ],
      }),
    ),
  );
  const loaded = await loadManifest(manifestPath);
  const track = loaded.manifest.tracks[0]!;
  assert.equal(track.test_command, undefined);
  assert.equal(track.respond_command, "scripts/respond.sh");
  assert.equal(track.judge_command, "scripts/judge.sh");
});

test("track with neither test_command nor respond/judge pair rejects", async () => {
  const manifestPath = await writeBenchmark(
    JSON.stringify(makeManifest({ tracks: [makeTrack({ test_command: undefined })] })),
  );
  await assert.rejects(
    () => loadManifest(manifestPath),
    /track must define either test_command or both respond_command and judge_command/,
  );
});

test("reference.oracle_command without respond/judge pair rejects", async () => {
  const manifestPath = await writeBenchmark(
    JSON.stringify(
      makeManifest({
        tracks: [
          makeTrack({
            reference: {
              perf_command: "scripts/reference-perf.sh",
              oracle_command: "scripts/oracle.sh",
            },
          }),
        ],
      }),
    ),
  );
  await assert.rejects(
    () => loadManifest(manifestPath),
    /track with reference\.oracle_command must define both respond_command and judge_command/,
  );
});

test("timeouts_seconds partial override loads", async () => {
  const manifestPath = await writeBenchmark(
    JSON.stringify(makeManifest({ tracks: [makeTrack({ timeouts_seconds: { judge: 60 } })] })),
  );
  const loaded = await loadManifest(manifestPath);
  const track = loaded.manifest.tracks[0]!;
  assert.deepEqual(track.timeouts_seconds, { judge: 60 });
});

test("timeouts_seconds rejects negative and zero values", async () => {
  const negativePath = await writeBenchmark(
    JSON.stringify(makeManifest({ tracks: [makeTrack({ timeouts_seconds: { judge: -5 } })] })),
  );
  await assert.rejects(
    () => loadManifest(negativePath),
    /tracks\.0\.timeouts_seconds\.judge/,
    "negative timeout must reject with the offending path",
  );

  const zeroPath = await writeBenchmark(
    JSON.stringify(makeManifest({ tracks: [makeTrack({ timeouts_seconds: { respond: 0 } })] })),
  );
  await assert.rejects(
    () => loadManifest(zeroPath),
    /tracks\.0\.timeouts_seconds\.respond/,
    "zero timeout must reject with the offending path",
  );
});

test("workspace_repo loads and defaults history to strip", async () => {
  const manifestPath = await writeBenchmark(
    JSON.stringify(
      makeManifest({
        tracks: [
          makeTrack({
            workspace_repo: { source: "https://example.com/acme/widget.git", ref: "v1.4.0" },
          }),
        ],
      }),
    ),
  );
  const loaded = await loadManifest(manifestPath);
  const track = loaded.manifest.tracks[0]!;
  assert.equal(track.workspace_repo?.source, "https://example.com/acme/widget.git");
  assert.equal(track.workspace_repo?.ref, "v1.4.0");
  assert.equal(track.workspace_repo?.history, "strip", "history must default to strip");
  // workspace_template is still honored when present (overlay base stays the repo).
  assert.equal(track.workspace_template, "workspace");
});

test("workspace_repo accepts squash and keep history policies", async () => {
  for (const history of ["squash", "keep"] as const) {
    const manifestPath = await writeBenchmark(
      JSON.stringify(
        makeManifest({
          tracks: [makeTrack({ workspace_repo: { source: "./vendor/widget", history } })],
        }),
      ),
    );
    const loaded = await loadManifest(manifestPath);
    assert.equal(loaded.manifest.tracks[0]!.workspace_repo?.history, history);
  }
});

test("workspace_template optional when workspace_repo is present", async () => {
  const manifestPath = await writeBenchmark(
    JSON.stringify(
      makeManifest({
        tracks: [
          makeTrack({ workspace_template: undefined, workspace_repo: { source: "./vendor/widget" } }),
        ],
      }),
    ),
  );
  const loaded = await loadManifest(manifestPath);
  const track = loaded.manifest.tracks[0]!;
  assert.equal(track.workspace_template, undefined);
  assert.equal(track.workspace_repo?.source, "./vendor/widget");
});

test("track with neither workspace_template nor workspace_repo rejects", async () => {
  const manifestPath = await writeBenchmark(
    JSON.stringify(makeManifest({ tracks: [makeTrack({ workspace_template: undefined })] })),
  );
  await assert.rejects(
    () => loadManifest(manifestPath),
    /track must define workspace_template, workspace_repo, or both/,
  );
});

test("workspace_repo rejects an unknown history policy", async () => {
  const manifestPath = await writeBenchmark(
    JSON.stringify(
      makeManifest({
        tracks: [makeTrack({ workspace_repo: { source: "./vendor/widget", history: "rewrite" } })],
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

test("findTrack returns first enabled track and supports named lookup", async () => {
  const manifestPath = await writeBenchmark(
    JSON.stringify(
      makeManifest({
        tracks: [
          makeTrack({ id: "disabled-first", enabled: false }),
          makeTrack({ id: "first-enabled" }),
          makeTrack({ id: "second-enabled" }),
        ],
      }),
    ),
  );
  const { manifest } = await loadManifest(manifestPath);

  assert.equal(findTrack(manifest).id, "first-enabled", "must skip disabled tracks");
  assert.equal(findTrack(manifest, "second-enabled").id, "second-enabled");

  assert.throws(() => findTrack(manifest, "nope"), /Track "nope" not found/);
  assert.throws(
    () => findTrack(manifest, "disabled-first"),
    /Track "disabled-first" not found/,
    "disabled tracks must not be reachable by name",
  );
});

test("findTrack throws when every track is disabled", async () => {
  const manifestPath = await writeBenchmark(
    JSON.stringify(makeManifest({ tracks: [makeTrack({ enabled: false })] })),
  );
  const { manifest } = await loadManifest(manifestPath);
  assert.throws(() => findTrack(manifest), /No enabled tracks/);
});

test("resolveDockerConfig prefers track.docker over manifest.docker", async () => {
  const manifestPath = await writeBenchmark(
    JSON.stringify(
      makeManifest({
        docker: { image: "manifest-image:latest" },
        tracks: [
          makeTrack({ id: "with-docker", docker: { image: "track-image:latest" } }),
          makeTrack({ id: "without-docker" }),
        ],
      }),
    ),
  );
  const { manifest } = await loadManifest(manifestPath);

  const withDocker = findTrack(manifest, "with-docker");
  assert.equal(resolveDockerConfig(manifest, withDocker)?.image, "track-image:latest");

  const withoutDocker = findTrack(manifest, "without-docker");
  assert.equal(
    resolveDockerConfig(manifest, withoutDocker)?.image,
    "manifest-image:latest",
    "track without docker must fall back to the manifest-level config",
  );
});

test("resolveDockerConfig defaults docker on when neither level defines docker", async () => {
  const manifestPath = await writeBenchmark(JSON.stringify(makeManifest()));
  const { manifest } = await loadManifest(manifestPath);
  assert.deepEqual(resolveDockerConfig(manifest, findTrack(manifest)), {
    enabled: true,
    dockerfile: "Dockerfile",
    run_args: [],
    mounts: [],
  });
});
