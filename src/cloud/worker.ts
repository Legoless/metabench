import { exec, type ExecOptions, type ExecResult } from "../util/exec.js";
import type { CloudMachine } from "./provider.js";

export interface FleetTransport {
  exec(machine: CloudMachine, command: string, timeoutMs: number): Promise<ExecResult>;
  syncRepo(machine: CloudMachine, localDir: string, remoteDir: string, extraExcludes?: string[]): Promise<void>;
  putFile(machine: CloudMachine, localFile: string, remoteFile: string): Promise<void>;
  fetchDir(machine: CloudMachine, remoteDir: string, localDir: string): Promise<void>;
}

type CommandRunner = (command: string, args: string[], opts?: ExecOptions) => Promise<ExecResult>;

// DigitalOcean stores user-data on the Droplet record. This script installs
// the toolchain only. Credentials are copied over SSH after the firewall is up.
export function workerCloudInit(): string {
  return `#cloud-config
package_update: true
packages:
  - docker.io
  - docker-buildx
  - git
  - ca-certificates
  - curl
  - rsync
runcmd:
  - systemctl enable --now docker
  - "curl -fsSL https://deb.nodesource.com/setup_24.x | bash"
  - apt-get install -y nodejs
  - mkdir -p /var/metabench/app /var/metabench/results
  - node -v
  - docker version
`;
}

export const REMOTE_APP = "/var/metabench/app";
export const REMOTE_RESULTS = "/var/metabench/results";
// systemd-run --collect unloads the unit once it finishes, so a reattach after
// completion sees LoadState=not-found. The run records its exit code here,
// which is the completion signal that survives unit GC.
export const REMOTE_EXIT_CODE_FILE = `${REMOTE_RESULTS}/.exit-code`;

export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

export function remoteWorkerCommand(input: {
  benchmark: string;
  harnesses: readonly string[];
  repeats: number;
  model?: string;
  skipJudge?: boolean;
  benchDir?: string;
  setupCmd?: string;
}): string {
  const harnessArgs = input.harnesses.map((harness) => `--harness ${shellQuote(harness)}`).join(" ");
  const modelArg = input.model ? ` --model ${shellQuote(input.model)}` : "";
  const skipJudge = input.skipJudge ? " --skip-judge" : "";
  // Run from the bench repo so discovery matches a local run there: its
  // benchmarks/ plus .metabench/ harness profiles. The env file stays in the app.
  const bin = input.benchDir
    ? `cd ${shellQuote(input.benchDir)} && METABENCH_ENV_FILE=${REMOTE_APP}/.env node ${REMOTE_APP}/bin/metabench.js`
    : "node bin/metabench.js";
  const run = `${bin} run --benchmark ${shellQuote(input.benchmark)} ${harnessArgs}${modelArg} --repeats ${String(input.repeats)}${skipJudge} --results-dir ${REMOTE_RESULTS} --cleanup full`;
  const script = [
    "set -euo pipefail",
    // Always record the exit code: systemd-run --collect unloads the unit on
    // ANY exit, and without the marker a failed toolchain step is
    // indistinguishable from a unit that never started.
    `trap 'rc=$?; mkdir -p ${REMOTE_RESULTS}; echo "$rc" > ${REMOTE_EXIT_CODE_FILE}; exit $rc' EXIT`,
    "npm ci --no-audit --no-fund",
    "npm run build",
    ...(input.setupCmd ? [input.setupCmd] : []),
    run,
  ].join("\n");
  const echo = input.harnesses.includes("echo") ? " --setenv=METABENCH_TEST_ECHO_ADAPTER=1" : "";
  return `systemd-run --unit=metabench --collect --working-directory=${REMOTE_APP}${echo} bash -lc ${shellQuote(script)}`;
}

export interface UnitStatus {
  state: "pending" | "running" | "done";
  ok: boolean;
  detail: string;
}

// `systemctl show` is the completion signal. `is-active` is false both before
// the unit exists and after it exits, so it cannot tell those apart.
export function parseSystemctlShow(text: string): UnitStatus {
  const fields = new Map<string, string>();
  for (const line of text.split("\n")) {
    const split = line.indexOf("=");
    if (split === -1) continue;
    fields.set(line.slice(0, split).trim(), line.slice(split + 1).trim());
  }
  const load = fields.get("LoadState") ?? "";
  const active = fields.get("ActiveState") ?? "";
  const result = fields.get("Result") ?? "";
  const status = fields.get("ExecMainStatus") ?? "";
  const detail = `load=${load || "-"} active=${active || "-"} result=${result || "-"} status=${status || "-"}`;
  if (load === "" || load === "not-found" || active === "") {
    return { state: "pending", ok: false, detail };
  }
  if (active === "active" || active === "activating" || active === "reloading") {
    return { state: "running", ok: false, detail };
  }
  const ok = result === "success" && status === "0";
  return { state: "done", ok, detail };
}

export const SYSTEMCTL_SHOW =
  "systemctl show metabench --property=LoadState,ActiveState,Result,ExecMainStatus --no-pager";

export function sshBaseArgs(machine: CloudMachine, knownHostsFile: string): string[] {
  return [
    "-i",
    machine.identityFile,
    "-o",
    "IdentitiesOnly=yes",
    "-o",
    "StrictHostKeyChecking=accept-new",
    "-o",
    `UserKnownHostsFile=${knownHostsFile}`,
    "-o",
    "ConnectTimeout=20",
    "-o",
    "BatchMode=yes",
  ];
}

// Root-anchored (leading slash) where a source path could legitimately share
// the name — src/results/ must survive the sync. `.git` and `node_modules`
// stay basename patterns so nested copies (e.g. docs/node_modules) are pruned.
// Every root .env* file may hold credentials; the env file reaches the VM separately.
const RSYNC_EXCLUDES = [".git", "node_modules", "/dist", "/docs/dist", "/results", "/benchmarks/personal", "/.env*"];

function rsyncRsh(machine: CloudMachine, knownHostsFile: string): string {
  return `ssh ${sshBaseArgs(machine, knownHostsFile).map(shellQuote).join(" ")}`;
}

function target(machine: CloudMachine): string {
  return `${machine.user}@${machine.host}`;
}

async function assertCommand(result: ExecResult, what: string): Promise<void> {
  if (result.exitCode === 0 && !result.timedOut) return;
  const detail = result.stderr.trim() || result.stdout.trim();
  throw new Error(
    `${what} failed (exit ${result.exitCode ?? "signal"}, timedOut=${result.timedOut})${detail ? `: ${detail}` : ""}`,
  );
}

export function createSshTransport(knownHostsFile: string, run: CommandRunner = exec): FleetTransport {
  return {
    async exec(machine, command, timeoutMs) {
      return run("ssh", [...sshBaseArgs(machine, knownHostsFile), target(machine), command], { timeoutMs });
    },
    async syncRepo(machine, localDir, remoteDir, extraExcludes = []) {
      const excludes = [...RSYNC_EXCLUDES, ...extraExcludes].flatMap((pattern) => ["--exclude", pattern]);
      const result = await run(
        "rsync",
        ["-a", ...excludes, "-e", rsyncRsh(machine, knownHostsFile), `${localDir}/`, `${target(machine)}:${remoteDir}/`],
        // Bench repos can carry hundreds of MB (libraries, instruction PDFs) and
        // parallel fleets share the operator's uplink.
        { timeoutMs: 20 * 60_000 },
      );
      await assertCommand(result, `rsync ${localDir}`);
    },
    async putFile(machine, localFile, remoteFile) {
      const copied = await run(
        "scp",
        [...sshBaseArgs(machine, knownHostsFile), localFile, `${target(machine)}:${remoteFile}`],
        { timeoutMs: 60_000 },
      );
      await assertCommand(copied, `scp ${localFile}`);
      const mode = await run(
        "ssh",
        [...sshBaseArgs(machine, knownHostsFile), target(machine), `chmod 600 ${shellQuote(remoteFile)}`],
        { timeoutMs: 30_000 },
      );
      await assertCommand(mode, `chmod ${remoteFile}`);
    },
    async fetchDir(machine, remoteDir, localDir) {
      const result = await run(
        "rsync",
        ["-a", "-e", rsyncRsh(machine, knownHostsFile), `${target(machine)}:${remoteDir}/`, `${localDir}/`],
        { timeoutMs: 10 * 60_000 },
      );
      await assertCommand(result, `rsync ${remoteDir}`);
    },
  };
}
