import { after, test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  BUILD_RETRY_DELAY_MS,
  bindMountSpec,
  buildGeneratedImage,
  buildImage,
  CLEANUP_BACKOFF_MS,
  createWorkspaceImage,
  ensureDockerAvailable,
  removeImage,
  runInContainer,
  stageRunArgv,
  stopDockerContainer,
  workspacePreparationDockerfile,
  type SleepFn,
} from "../runner/docker.js";
import { cleanupEgressGateway } from "../runner/docker-network.js";
import { loadManifest, resolveDockerConfig, findInstruction } from "../benchmarks/manifest.js";
import { runBenchmark } from "../runner/orchestrator.js";
import type { HarnessAdapter } from "../adapters/types.js";
import { exec, type ExecResult } from "../util/exec.js";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const cleanupJournalDir = await mkdtemp(join(tmpdir(), "metabench-cleanup-docker-test-"));
process.env.METABENCH_CLEANUP_JOURNAL_DIR = cleanupJournalDir;
after(async () => {
  delete process.env.METABENCH_CLEANUP_JOURNAL_DIR;
  await rm(cleanupJournalDir, { recursive: true, force: true });
});
const SWIFT_BENCHMARKS = ["coingen/cn0", "coingen/cn1", "mining/randomx"];
const SWIFT_PREPARE =
  "swift package resolve --scratch-path /tmp/swiftpm-build && rm -rf /tmp/swiftpm-build";

function dockerResult(exitCode = 0, stderr = ""): ExecResult {
  return {
    exitCode,
    signal: null,
    stdout: "",
    stderr,
    timedOut: false,
    wallClockMs: 1,
  };
}

// Retry/backoff waits are injected so tests exercise the retry paths instantly.
const instantSleep: SleepFn = async () => {};

function recordingSleep(delays: number[]): SleepFn {
  return async (ms) => {
    delays.push(ms);
  };
}

test("workspace preparation Dockerfile owns the mount and working directory", () => {
  assert.equal(
    workspacePreparationDockerfile(SWIFT_PREPARE),
    [
      "# syntax=docker/dockerfile:1",
      "ARG BASE_IMAGE",
      "FROM ${BASE_IMAGE}",
      `RUN --mount=type=bind,from=workspace,target=/workspace,ro cd /workspace && ${SWIFT_PREPARE}`,
      "ARG AGENT_USER",
      // Again only for a non-root agent's HOME=/tmp, then handed to the agent uid;
      // both need root, so an image whose USER is non-root skips them.
      `RUN --mount=type=bind,from=workspace,target=/workspace,ro { [ -z "$AGENT_USER" ] || [ "$(id -u)" != 0 ]; } && exit 0; ` +
        `cd /workspace && export HOME=/tmp && ${SWIFT_PREPARE}`,
      'RUN if [ -n "$AGENT_USER" ] && [ "$(id -u)" = 0 ]; then find /tmp -mindepth 1 -maxdepth 1 -exec chown -R "$AGENT_USER" {} +; fi',
      "",
    ].join("\n"),
  );
});

test("buildGeneratedImage builds from a private context it removes, once per Dockerfile text", async () => {
  const contexts: string[] = [];
  const run: typeof exec = async (_command, args) => {
    if (args[0] !== "build") return { ...dockerResult(), stdout: "sha256:generated\n" };
    const dockerfile = args[args.indexOf("-f") + 1]!;
    contexts.push(dirname(dockerfile));
    assert.equal(await readFile(dockerfile, "utf8"), "FROM scratch\n");
    assert.equal((await stat(dirname(dockerfile))).mode & 0o077, 0, "context is private to this user");
    return dockerResult();
  };
  const ref = "metabench-generated-test:latest";
  const first = await buildGeneratedImage("FROM scratch\n", ref, { BASE_IMAGE: "b" }, undefined, run);
  const again = await buildGeneratedImage("FROM scratch\n", ref, { BASE_IMAGE: "b" }, undefined, run);
  assert.deepEqual(again, first);
  assert.equal(contexts.length, 1, "the second call is memoized despite a fresh random context");
  assert.equal(dirname(contexts[0]!), tmpdir());
  await assert.rejects(stat(contexts[0]!), "the build context is removed afterwards");
});

test("buildImage passes named build contexts to docker", async () => {
  const calls: string[][] = [];
  await buildImage(
    "/bench",
    "Dockerfile",
    "metabench-build-context:latest",
    undefined,
    undefined,
    { base: "/repo/base" },
    async (_command, args) => {
      calls.push(args);
      return args[0] === "build" ? dockerResult() : { ...dockerResult(), stdout: "sha256:context\n" };
    },
  );
  assert.deepEqual(calls[0]?.filter((_, index, args) => args[index - 1] === "--build-context"), [
    "base=/repo/base",
  ]);
});

test("buildImage retries a transient network failure once and surfaces its diagnostic", async (t) => {
  let builds = 0;
  const delays: number[] = [];
  const stderrWrite = t.mock.method(process.stderr, "write", () => true);
  const identity = await buildImage(
    "/bench",
    "Dockerfile",
    "metabench-build-retry:latest",
    undefined,
    undefined,
    undefined,
    async (_command, args) => {
      if (args[0] === "build") {
        builds += 1;
        return builds === 1
          ? dockerResult(
              1,
              "unrelated build output with token=do-not-log\n" +
                "error pulling image configuration: dial tcp: i/o timeout",
            )
          : dockerResult();
      }
      return { ...dockerResult(), stdout: "sha256:retried\n" };
    },
    recordingSleep(delays),
  );
  assert.equal(builds, 2);
  assert.deepEqual(delays, [BUILD_RETRY_DELAY_MS]);
  assert.deepEqual(identity, { ref: "metabench-build-retry:latest", id: "sha256:retried" });
  const diagnostic = stderrWrite.mock.calls.map((call) => String(call.arguments[0])).join("");
  assert.match(diagnostic, /dial tcp: i\/o timeout/);
  assert.doesNotMatch(diagnostic, /do-not-log/);
});

test("buildImage throws immediately on a permanent build failure", async () => {
  let builds = 0;
  await assert.rejects(
    () => buildImage(
      "/bench",
      "Dockerfile",
      "metabench-build-permanent:latest",
      undefined,
      undefined,
      undefined,
      async () => {
        builds += 1;
        return dockerResult(1, "dockerfile parse error on line 3: unknown instruction: frobnicate");
      },
      instantSleep,
    ),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(
        error.message,
        "docker build failed for metabench-build-permanent:latest (exit 1).\n" +
          "stdout:\n\n" +
          "stderr:\ndockerfile parse error on line 3: unknown instruction: frobnicate",
      );
      return true;
    },
  );
  assert.equal(builds, 1);
});

test("buildImage does not retry npm test output that merely says timeout", async () => {
  let builds = 0;
  await assert.rejects(
    () =>
      buildImage(
        "/bench",
        "Dockerfile",
        "metabench-build-command-timeout:latest",
        undefined,
        undefined,
        undefined,
        async () => {
          builds += 1;
          return {
            ...dockerResult(1, "unit test timeout: expected 5ms"),
            stdout: "#8 RUN npm test\n",
          };
        },
        instantSleep,
      ),
    /unit test timeout/,
  );
  assert.equal(builds, 1);
});

test("buildImage does not retry an npm test assertion containing an HTTP 5xx status", async () => {
  let builds = 0;
  await assert.rejects(
    () =>
      buildImage(
        "/bench",
        "Dockerfile",
        "metabench-build-command-http-status:latest",
        undefined,
        undefined,
        undefined,
        async () => {
          builds += 1;
          return {
            ...dockerResult(1, "AssertionError: expected response code: 502 but got 200"),
            stdout: "#8 RUN npm test\n",
          };
        },
        instantSleep,
      ),
    /expected response code: 502/,
  );
  assert.equal(builds, 1);
});

test("buildImage gives up after the retry also fails transiently", async () => {
  let builds = 0;
  await assert.rejects(
    () => buildImage(
      "/bench",
      "Dockerfile",
      "metabench-build-flaky:latest",
      undefined,
      undefined,
      undefined,
      async () => {
        builds += 1;
        return dockerResult(1, "Get https://registry-1.docker.io/v2/: net/http: request canceled");
      },
      instantSleep,
    ),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /initial transient failure/);
      assert.match(error.message, /final failure/);
      return true;
    },
  );
  assert.equal(builds, 2);
});

test("removeImage retries and verifies that an ephemeral image is absent", async () => {
  let removals = 0;
  await removeImage("metabench-judge-secret:latest", async (_command, args) => {
    if (args[0] === "rmi") {
      removals += 1;
      return {
        exitCode: 0,
        signal: null,
        stdout: "",
        stderr: "",
        timedOut: false,
        wallClockMs: 1,
      };
    }
    return {
      exitCode: removals === 1 ? 0 : 1,
      signal: null,
      stdout: "",
      stderr: removals === 1 ? "" : "No such image",
      timedOut: false,
      wallClockMs: 1,
    };
  }, instantSleep);
  assert.equal(removals, 2);
});

test("removeImage fails closed when Docker cannot confirm cleanup", async () => {
  let removals = 0;
  const delays: number[] = [];
  await assert.rejects(
    () => removeImage("metabench-judge-stuck:latest", async (_command, args) => {
      if (args[0] === "rmi") removals += 1;
      return {
        exitCode: 1,
        signal: null,
        stdout: "",
        stderr: "daemon unavailable",
        timedOut: false,
        wallClockMs: 1,
      };
    }, recordingSleep(delays)),
    /image cleanup failed after 3 attempts/,
  );
  assert.equal(removals, 3);
  assert.deepEqual(delays, [...CLEANUP_BACKOFF_MS]);
});

test("createWorkspaceImage removes a committed ref when post-commit inspection fails", async () => {
  const calls: string[] = [];
  let removingImage = false;
  await assert.rejects(
    () => createWorkspaceImage(
      { ref: "base:latest", id: "sha256:base" },
      "/tmp/workspace",
      "metabench-agent-workspace:latest",
      undefined,
      async (_command, args) => {
        calls.push(args.join(" "));
        if (args[0] === "rmi") {
          removingImage = true;
          return dockerResult();
        }
        if (args[0] === "image" && args[1] === "inspect") {
          return removingImage
            ? dockerResult(1, "No such image")
            : dockerResult(1, "post-commit inspect failed");
        }
        if (args[0] === "inspect") return dockerResult(1, "No such container");
        return dockerResult();
      },
    ),
    /docker image inspect failed.*post-commit inspect failed/s,
  );
  assert.ok(calls.some((call) => call.startsWith("commit ")));
  assert.ok(calls.some((call) => call.startsWith("rm -f ")));
  assert.ok(calls.includes("rmi -f metabench-agent-workspace:latest"));
  // The helper's PID 1 is `sleep`, which ignores SIGTERM: a graceful stop would
  // only wait out the grace period inside the agent's measured wall clock.
  assert.ok(calls.some((call) => /^stop -t 0 metabench-image-/.test(call)));
});

test("createWorkspaceImage preserves operation and aggregate cleanup failures", async () => {
  let containerRemovals = 0;
  let imageRemovals = 0;
  await assert.rejects(
    () => createWorkspaceImage(
      { ref: "base:latest", id: "sha256:base" },
      "/tmp/workspace",
      "metabench-agent-stuck:latest",
      undefined,
      async (_command, args) => {
        if (args[0] === "rm") containerRemovals += 1;
        if (args[0] === "rmi") imageRemovals += 1;
        if (args[0] === "image" && args[1] === "inspect") {
          return dockerResult(1, "post-commit inspect failed");
        }
        if (args[0] === "inspect" || args[0] === "rm" || args[0] === "rmi") {
          return dockerResult(1, "daemon unavailable");
        }
        return dockerResult();
      },
      instantSleep,
    ),
    (error: unknown) => {
      assert.ok(error instanceof AggregateError);
      assert.equal(error.errors.length, 3);
      assert.match(String(error.errors[0]), /post-commit inspect failed/);
      assert.match(String(error.errors[1]), /container cleanup failed/);
      assert.match(String(error.errors[2]), /image cleanup failed/);
      return true;
    },
  );
  assert.equal(containerRemovals, 3);
  assert.equal(imageRemovals, 3);
});

test("egress gateway cleanup retries Docker removals and removes its host directory", async () => {
  const hostProxyDir = await mkdtemp(join(tmpdir(), "metabench-proxy-test-"));
  await writeFile(join(hostProxyDir, "proxy.js"), "test\n", "utf8");
  let containerRemovals = 0;
  let networkRemovals = 0;
  await cleanupEgressGateway(
    { proxyName: "proxy", networkName: "network", hostProxyDir },
    async (_command, args) => {
      if (args[0] === "rm") {
        containerRemovals += 1;
        return dockerResult();
      }
      if (args[0] === "inspect") {
        return containerRemovals < 2 ? dockerResult() : dockerResult(1, "No such container");
      }
      if (args[0] === "network" && args[1] === "rm") {
        networkRemovals += 1;
        return networkRemovals < 2 ? dockerResult(1, "network has endpoints") : dockerResult();
      }
      if (args[0] === "network" && args[1] === "inspect") {
        return networkRemovals < 2 ? dockerResult() : dockerResult(1, "No such network");
      }
      return dockerResult(1, "unexpected command");
    },
  );
  assert.equal(containerRemovals, 2);
  assert.equal(networkRemovals, 2);
  await assert.rejects(() => stat(hostProxyDir), /ENOENT/);
});

test("egress gateway cleanup surfaces Docker failures after removing host files", async () => {
  const hostProxyDir = await mkdtemp(join(tmpdir(), "metabench-proxy-test-"));
  await writeFile(join(hostProxyDir, "proxy.js"), "test\n", "utf8");
  let containerRemovals = 0;
  let networkRemovals = 0;
  await assert.rejects(
    () => cleanupEgressGateway(
      { proxyName: "proxy", networkName: "network", hostProxyDir },
      async (_command, args) => {
        if (args[0] === "rm") containerRemovals += 1;
        if (args[0] === "network" && args[1] === "rm") networkRemovals += 1;
        return dockerResult(1, "daemon unavailable");
      },
    ),
    (error: unknown) => {
      assert.ok(error instanceof AggregateError);
      assert.equal(error.errors.length, 2);
      assert.match(String(error.errors[0]), /container cleanup failed/);
      assert.match(String(error.errors[1]), /network cleanup failed/);
      return true;
    },
  );
  assert.equal(containerRemovals, 3);
  assert.equal(networkRemovals, 3);
  await assert.rejects(() => stat(hostProxyDir), /ENOENT/);
});

for (const slug of SWIFT_BENCHMARKS) {
  test(`${slug} keeps its Dockerfile to the base image`, async () => {
    const benchmarkDir = join(repoRoot, "benchmarks", slug);
    const loaded = await loadManifest(join(benchmarkDir, "benchmark.json"));

    assert.equal(await readFile(join(benchmarkDir, "Dockerfile"), "utf8"), "FROM swift:6.1-jammy\n");
    assert.equal(resolveDockerConfig(loaded.manifest, findInstruction(loaded.manifest)).prepare, SWIFT_PREPARE);
  });
}

test("stageRunArgv keeps the named container inspectable until explicit cleanup", () => {
  const req = {
    benchmarkDir: "/bench",
    command: "./judge/run.sh",
    mounts: [{ host: "/host/out", container: "/out", readonly: false }],
    env: { METABENCH_OUT: "/out/judge.json" },
    workdir: "/workspace",
    runArgs: ["--network=none"],
  };
  const argv = stageRunArgv(req, "img:latest", "metabench-abc");
  assert.deepEqual(argv.slice(0, 3), ["run", "--name", "metabench-abc"]);
  assert.equal(argv.includes("--rm"), false);
  assert.deepEqual(argv.slice(-4), ["img:latest", "/bin/sh", "-c", "./judge/run.sh"]);
  assert.equal(argv.at(argv.indexOf("img:latest") - 1), "--sig-proxy=false");

  const separated = stageRunArgv({ ...req, runArgs: ["--"] }, "img:latest", "metabench-abc");
  assert.deepEqual(
    separated.slice(separated.indexOf("--sig-proxy=false"), separated.indexOf("img:latest") + 1),
    ["--sig-proxy=false", "--", "img:latest"],
  );
});

test("stage mounts use --mount so a host path containing ':' still binds", () => {
  const argv = stageRunArgv(
    {
      benchmarkDir: "/bench",
      command: "true",
      mounts: [
        { host: "/results/run-2026-09-23T12:00/out", container: "/out", readonly: false },
        { host: "/bench", container: "/benchmark", readonly: true },
      ],
      env: {},
    },
    "img:latest",
    "metabench-abc",
  );
  assert.equal(argv.includes("-v"), false);
  assert.deepEqual(
    argv.flatMap((arg, i) => (arg === "--mount" ? [argv[i + 1]] : [])),
    [
      "type=bind,source=/results/run-2026-09-23T12:00/out,target=/out",
      "type=bind,source=/bench,target=/benchmark,readonly",
    ],
  );
  // Docker parses --mount as CSV: a comma or quote in a path must be quoted.
  assert.equal(
    bindMountSpec('/tmp/a,b"c', "/x", true),
    'type=bind,"source=/tmp/a,b""c",target=/x,readonly',
  );
});

test("ensureDockerAvailable keeps docker's own diagnostic", async () => {
  const saved = { host: process.env.DOCKER_HOST, context: process.env.DOCKER_CONTEXT };
  process.env.DOCKER_HOST = "unix:///nonexistent/metabench-docker-test.sock";
  delete process.env.DOCKER_CONTEXT;
  try {
    await assert.rejects(ensureDockerAvailable(), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /^Docker is required for benchmark execution \(is the Docker daemon running\?\): \S/);
      return true;
    });
  } finally {
    for (const [key, value] of [["DOCKER_HOST", saved.host], ["DOCKER_CONTEXT", saved.context]] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

const stageRequest = {
  benchmarkDir: "/bench",
  command: "./judge/run.sh",
  mounts: [{ host: "/host/out", container: "/out", readonly: false }],
  env: { METABENCH_OUT: "/out/judge.json" },
  workdir: "/workspace",
};

function withCleanupMode(mode: "container" | "none", fn: () => Promise<void>): Promise<void> {
  const previous = process.env.METABENCH_CLEANUP;
  process.env.METABENCH_CLEANUP = mode;
  return fn().finally(() => {
    if (previous === undefined) delete process.env.METABENCH_CLEANUP;
    else process.env.METABENCH_CLEANUP = previous;
  });
}

function exitedState(exitCode: number): ExecResult {
  return {
    ...dockerResult(),
    stdout: JSON.stringify({
      Status: "exited",
      StartedAt: "2026-07-27T12:00:00Z",
      Error: "",
      ExitCode: exitCode,
    }),
  };
}

test("runInContainer treats a verified command exit 125 as a stage result", async () => {
  await withCleanupMode("container", async () => {
    const calls: string[][] = [];
    const result = await runInContainer(
      stageRequest,
      { ref: "img:latest", id: "sha256:test" },
      async (_command, args) => {
        calls.push(args);
        if (args[0] === "run") {
          return dockerResult(125, "Cannot connect to the Docker daemon");
        }
        if (args[0] === "inspect" && args.includes("{{json .State}}")) {
          return exitedState(125);
        }
        if (args[0] === "rm") return dockerResult();
        return dockerResult(1, "No such container");
      },
      instantSleep,
    );
    assert.equal(result.exitCode, 125);
    assert.match(result.stderr, /Cannot connect/);
    assert.ok(calls.some((args) => args[0] === "rm"));
  });
});

test("runInContainer rejects a failure that Docker cannot prove ran in the container", async () => {
  await withCleanupMode("container", async () => {
    await assert.rejects(
      () =>
        runInContainer(
          stageRequest,
          { ref: "img:latest", id: "sha256:test" },
          async (_command, args) => {
            if (args[0] === "run") return dockerResult(125, "daemon unavailable");
            if (args[0] === "inspect" && args.includes("{{json .State}}")) {
              return {
                ...dockerResult(),
                stdout: JSON.stringify({
                  Status: "created",
                  StartedAt: "0001-01-01T00:00:00Z",
                  Error: "mount setup failed",
                  ExitCode: 0,
                }),
              };
            }
            if (args[0] === "rm") return dockerResult();
            return dockerResult(1, "No such container");
          },
          instantSleep,
        ),
      /did not complete as a verified container command/,
    );
  });
});

test("runInContainer explicitly removes successful containers", async () => {
  await withCleanupMode("container", async () => {
    const calls: string[][] = [];
    const result = await runInContainer(
      stageRequest,
      { ref: "img:latest", id: "sha256:test" },
      async (_command, args) => {
        calls.push(args);
        if (args[0] === "run" || args[0] === "rm") return dockerResult();
        return dockerResult(1, "No such container");
      },
      instantSleep,
    );
    assert.equal(result.exitCode, 0);
    assert.ok(calls.some((args) => args[0] === "rm"));
  });
});

test("runInContainer retains successful containers in cleanup=none", async () => {
  await withCleanupMode("none", async () => {
    const calls: string[][] = [];
    await runInContainer(
      stageRequest,
      { ref: "img:latest", id: "sha256:test" },
      async (_command, args) => {
        calls.push(args);
        if (args[0] === "inspect") return { ...dockerResult(), stdout: "false\n" };
        return dockerResult();
      },
      instantSleep,
    );
    assert.equal(calls.some((args) => args[0] === "rm"), false);
    assert.equal(calls.some((args) => args[0] === "kill"), true);
  });
});

test("runInContainer copies /workspace before removing the container", async () => {
  await withCleanupMode("container", async () => {
    const dest = await mkdtemp(join(tmpdir(), "metabench-capture-"));
    try {
      const calls: string[][] = [];
      const result = await runInContainer(
        { ...stageRequest, captureWorkspaceTo: dest },
        { ref: "img:latest", id: "sha256:test" },
        async (command, args) => {
          calls.push([command, ...args]);
          if (command === "docker" && (args[0] === "run" || args[0] === "cp" || args[0] === "rm")) return dockerResult();
          if (command === "chmod") return dockerResult();
          return dockerResult(1, "No such container");
        },
        instantSleep,
      );
      assert.equal(result.exitCode, 0);
      const cpAt = calls.findIndex((call) => call[1] === "cp");
      const chmodAt = calls.findIndex((call) => call[0] === "chmod");
      const rmAt = calls.findIndex((call) => call[1] === "rm");
      assert.ok(cpAt >= 0 && chmodAt > cpAt && rmAt > chmodAt);
      assert.match(calls[cpAt]![2]!, /^metabench-[0-9a-f]+:\/workspace\/\.$/);
      assert.equal(calls[cpAt]![3], dest);
      assert.deepEqual(calls[chmodAt]!.slice(1), ["-R", "u+rwX", dest]);
    } finally {
      await rm(dest, { recursive: true, force: true });
    }
  });
});

test("runInContainer keeps the stage result when the workspace copy fails", async () => {
  await withCleanupMode("container", async () => {
    const dest = await mkdtemp(join(tmpdir(), "metabench-capture-fail-"));
    try {
      const calls: string[][] = [];
      const result = await runInContainer(
        { ...stageRequest, captureWorkspaceTo: dest },
        { ref: "img:latest", id: "sha256:test" },
        async (command, args) => {
          calls.push([command, ...args]);
          if (command === "docker" && args[0] === "cp") return dockerResult(1, "copy failed");
          if (command === "docker" && (args[0] === "run" || args[0] === "rm")) return dockerResult();
          return dockerResult(1, "No such container");
        },
        instantSleep,
      );
      assert.equal(result.exitCode, 0);
      assert.equal(calls.some((call) => call[0] === "chmod"), false);
      assert.ok(calls.some((call) => call[1] === "rm"));
    } finally {
      await rm(dest, { recursive: true, force: true });
    }
  });
});

test("runInContainer copies /workspace before reaping a timed-out container", async () => {
  await withCleanupMode("container", async () => {
    const dest = await mkdtemp(join(tmpdir(), "metabench-capture-timeout-"));
    try {
      const calls: string[][] = [];
      const result = await runInContainer(
        { ...stageRequest, captureWorkspaceTo: dest },
        { ref: "img:latest", id: "sha256:test" },
        async (command, args) => {
          calls.push([command, ...args]);
          if (command === "docker" && args[0] === "run") return { ...dockerResult(), timedOut: true };
          if (command === "docker" && args[0] === "cp") return dockerResult();
          if (command === "chmod") return dockerResult();
          if (command === "docker" && args[0] === "rm") return dockerResult();
          return dockerResult(1, "No such container");
        },
        instantSleep,
      );
      assert.equal(result.timedOut, true);
      const cpAt = calls.findIndex((call) => call[1] === "cp");
      const rmAt = calls.findIndex((call) => call[1] === "rm");
      assert.ok(cpAt >= 0 && rmAt > cpAt);
    } finally {
      await rm(dest, { recursive: true, force: true });
    }
  });
});

test("stopDockerContainer stops a running container without removing it", async () => {
  const calls: string[][] = [];
  let killIssued = false;
  await stopDockerContainer("metabench-harness-x", async (_command, args) => {
    calls.push(args);
    if (args[0] === "kill") {
      killIssued = true;
      return dockerResult();
    }
    return { ...dockerResult(), stdout: killIssued ? "false\n" : "true\n" };
  });
  assert.equal(killIssued, true);
  assert.ok(!calls.some((args) => args[0] === "rm" || args[0] === "rmi"));
});

test("stopDockerContainer treats an already-removed container as stopped", async () => {
  await stopDockerContainer("metabench-harness-gone", async (_command, args) => {
    if (args[0] === "kill") return dockerResult(1, "No such container");
    return dockerResult(1, "Error: No such object: metabench-harness-gone");
  });
});

test("stopDockerContainer fails closed when the container keeps running", async () => {
  let kills = 0;
  const delays: number[] = [];
  await assert.rejects(
    () => stopDockerContainer("metabench-harness-stuck", async (_command, args) => {
      if (args[0] === "kill") {
        kills += 1;
        return dockerResult(1, "kill refused");
      }
      return { ...dockerResult(), stdout: "true\n" };
    }, recordingSleep(delays)),
    /container stop failed after 3 attempts/,
  );
  assert.equal(kills, 3);
  assert.deepEqual(delays, [...CLEANUP_BACKOFF_MS]);
});

// A git workspace clone can hold a tokenized origin URL until `remote set-url`
// runs, so a hard kill mid-clone must leave it in the cleanup journal for the
// next run to reap; a finished run drops the entry again.
test("a git workspace clone dir is journaled during the clone and forgotten after", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "metabench-repo-journal-"));
  const journalText = async (): Promise<string> => {
    const files = (await readdir(cleanupJournalDir)).filter((file) => file.endsWith(".json"));
    return (await Promise.all(files.map((file) => readFile(join(cleanupJournalDir, file), "utf8")))).join("\n");
  };
  let duringClone: string | undefined;
  const server = createServer((_req, res) => {
    void journalText().then((text) => {
      duringClone ??= text;
      res.writeHead(404).end();
    });
  });
  await new Promise<void>((listening) => server.listen(0, "127.0.0.1", listening));
  const ref = "metabench-benchmark-tstjournal-git:latest";
  t.after(async () => {
    server.close();
    await exec("docker", ["rmi", "-f", ref], { timeoutMs: 60_000 });
    await rm(root, { recursive: true, force: true });
  });
  const dir = join(root, "benchmarks", "tstjournal", "git");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "prompt.md"), "task\n");
  await writeFile(join(dir, "Dockerfile"), "FROM scratch\n");
  await writeFile(
    join(dir, "benchmark.json"),
    JSON.stringify({
      suite: "tstjournal",
      id: "git",
      title: "t",
      output: { files: ["a.txt"] },
      docker: { image: ref },
      workspace: { type: "git", source: `http://127.0.0.1:${(server.address() as AddressInfo).port}/repo.git` },
    }),
  );
  const adapter = {
    name: "journal-fixture",
    settings: { effort: "not_applicable" as const },
    trusted: true,
    describe: async () => ({ version: "test" }),
  };
  await assert.rejects(
    runBenchmark({
      loaded: await loadManifest(join(dir, "benchmark.json")),
      adapter: adapter as unknown as HarnessAdapter,
      resultsRoot: join(root, "results"),
      metabenchVersion: "test",
      repeat: 1,
    }),
    /git clone .* failed/,
  );
  assert.match(duringClone ?? "", /metabench-[^"]+-repo-src/, "journaled before the clone runs");
  assert.doesNotMatch(await journalText(), /-repo-src/, "forgotten once the run cleans it up");
});
