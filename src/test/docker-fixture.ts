import assert from "node:assert/strict";
import { exec } from "../util/exec.js";

// The Docker-backed tests build their fixture benchmarks FROM this image.
const FIXTURE_IMAGE = "node:22-slim";

// Docker is a hard test prerequisite: fail loudly instead of skipping, and pull
// the fixture base image when the local cache does not have it yet.
export async function requireDockerFixtureImage(): Promise<void> {
  const docker = await exec("docker", ["version"], { timeoutMs: 30_000 });
  assert.equal(docker.exitCode, 0, `Docker daemon required for the isolation tests:\n${docker.stderr}`);
  const image = await exec("docker", ["image", "inspect", FIXTURE_IMAGE], { timeoutMs: 30_000 });
  if (image.exitCode === 0) return;
  const pull = await exec("docker", ["pull", FIXTURE_IMAGE], { timeoutMs: 600_000 });
  assert.equal(pull.exitCode, 0, `docker pull ${FIXTURE_IMAGE} failed:\n${pull.stderr}`);
}
