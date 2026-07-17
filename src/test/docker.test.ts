import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createWorkspaceImage,
  removeImage,
  stageRunArgv,
  stopDockerContainer,
  workspacePreparationDockerfile,
} from "../runner/docker.js";
import { cleanupEgressGateway } from "../runner/docker-network.js";
import { loadManifest, resolveDockerConfig, findInstruction } from "../benchmarks/manifest.js";
import type { ExecResult } from "../util/exec.js";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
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

test("workspace preparation Dockerfile owns the mount and working directory", () => {
  assert.equal(
    workspacePreparationDockerfile(SWIFT_PREPARE),
    [
      "# syntax=docker/dockerfile:1",
      "ARG BASE_IMAGE",
      "FROM ${BASE_IMAGE}",
      `RUN --mount=type=bind,from=workspace,target=/workspace,ro cd /workspace && ${SWIFT_PREPARE}`,
      "",
    ].join("\n"),
  );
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
  });
  assert.equal(removals, 2);
});

test("removeImage fails closed when Docker cannot confirm cleanup", async () => {
  let removals = 0;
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
    }),
    /image cleanup failed after 3 attempts/,
  );
  assert.equal(removals, 3);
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

test("stageRunArgv includes --rm by default and drops it for cleanup=none", () => {
  const req = {
    benchmarkDir: "/bench",
    command: "./judge/run.sh",
    mounts: [{ host: "/host/out", container: "/out", readonly: false }],
    env: { METABENCH_OUT: "/out/judge.json" },
    workdir: "/workspace",
    runArgs: ["--network=none"],
  };
  const removing = stageRunArgv(req, "img:latest", "metabench-abc", true);
  assert.deepEqual(removing.slice(0, 4), ["run", "--rm", "--name", "metabench-abc"]);
  const keeping = stageRunArgv(req, "img:latest", "metabench-abc", false);
  assert.deepEqual(keeping.slice(0, 3), ["run", "--name", "metabench-abc"]);
  assert.deepEqual(removing.filter((arg) => arg !== "--rm"), keeping);
  assert.deepEqual(keeping.slice(-3), ["/bin/sh", "-c", "./judge/run.sh"]);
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
  await assert.rejects(
    () => stopDockerContainer("metabench-harness-stuck", async (_command, args) => {
      if (args[0] === "kill") {
        kills += 1;
        return dockerResult(1, "kill refused");
      }
      return { ...dockerResult(), stdout: "true\n" };
    }),
    /container stop failed after 3 attempts/,
  );
  assert.equal(kills, 3);
});
