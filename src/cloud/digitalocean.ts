import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { MachineClass } from "../benchmarks/manifest.js";
import { exec, type ExecOptions, type ExecResult } from "../util/exec.js";
import { expandHome, metabenchHomes } from "../util/metabench-paths.js";
import { workerCloudInit } from "./worker.js";
import type { CloudProvider } from "./provider.js";
import { parseSshCidr } from "./plan.js";

const DigitalOceanProfileSchema = z.object({
  name: z.literal("digitalocean"),
  context: z.string().min(1).optional(),
  region: z.string().min(1),
  image: z.string().min(1),
  sshKey: z.string().min(1).optional(),
  identityFile: z.string().min(1).optional(),
  sizes: z.object({
    standard: z.string().min(1),
    heavy: z.string().min(1),
  }),
  project: z.string().min(1).optional(),
});

export type DigitalOceanProfile = z.infer<typeof DigitalOceanProfileSchema>;

export type DigitalOceanAccount = DigitalOceanProfile & {
  context: string;
  sshKey: string;
  identityFile: string;
};

const ACCOUNT_FIELDS = ["context", "sshKey", "identityFile"] as const;

export function requireDigitalOceanAccount(profile: DigitalOceanProfile): DigitalOceanAccount {
  const missing = ACCOUNT_FIELDS.filter((field) => !profile[field]);
  if (missing.length > 0) {
    throw new Error(
      `DigitalOcean account settings are unset (${missing.join(", ")}). ` +
        "Set context, sshKey, and identityFile in .metabench/clouds/digitalocean.json " +
        "or ~/.metabench/clouds/digitalocean.json, or with DIGITALOCEAN_CONTEXT, " +
        "METABENCH_CLOUD_SSH_KEY, and METABENCH_SSH_IDENTITY.",
    );
  }
  return profile as DigitalOceanAccount;
}

type CommandRunner = (command: string, args: string[], opts?: ExecOptions) => Promise<ExecResult>;

const SHARED_TAG = "metabench";

export function runTag(runId: string): string {
  return `metabench-run-${runId}`;
}

export function firewallName(runId: string): string {
  return `metabench-${runId}`;
}

export function dropletName(runId: string, benchmark: string): string {
  const slug = benchmark.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return `${runId}-${slug}`.slice(0, 63);
}

export function builtInDigitalOceanProfilePath(): string {
  const moduleDir = fileURLToPath(new URL(".", import.meta.url));
  return resolve(moduleDir, "..", "..", "clouds", "digitalocean.json");
}

export async function loadDigitalOceanProfile(options: {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  builtInPath?: string;
} = {}): Promise<DigitalOceanProfile> {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const builtInPath = options.builtInPath ?? builtInDigitalOceanProfilePath();
  let merged: Record<string, unknown> = await readJson(builtInPath);
  for (const home of [...metabenchHomes(env, cwd)].reverse()) {
    const overlay = join(home, "clouds", "digitalocean.json");
    if (!(await exists(overlay))) continue;
    merged = mergeProfile(merged, await readJson(overlay));
  }
  if (env.DIGITALOCEAN_CONTEXT?.trim()) merged.context = env.DIGITALOCEAN_CONTEXT.trim();
  if (env.METABENCH_CLOUD_REGION?.trim()) merged.region = env.METABENCH_CLOUD_REGION.trim();
  if (env.METABENCH_CLOUD_SSH_KEY?.trim()) merged.sshKey = env.METABENCH_CLOUD_SSH_KEY.trim();
  if (env.METABENCH_SSH_IDENTITY?.trim()) merged.identityFile = env.METABENCH_SSH_IDENTITY.trim();
  if (env.METABENCH_CLOUD_PROJECT?.trim()) merged.project = env.METABENCH_CLOUD_PROJECT.trim();
  const parsed = DigitalOceanProfileSchema.safeParse(merged);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`).join("; ");
    throw new Error(`Invalid DigitalOcean profile: ${issues}`);
  }
  return {
    ...parsed.data,
    ...(parsed.data.identityFile ? { identityFile: expandHome(parsed.data.identityFile, env) } : {}),
  };
}

export function dropletCreateArgs(input: {
  profile: DigitalOceanAccount;
  runId: string;
  benchmark: string;
  class: MachineClass;
  userDataFile: string;
  projectId?: string;
}): string[] {
  const args = [
    "compute", "droplet", "create", dropletName(input.runId, input.benchmark),
    "--image", input.profile.image,
    "--size", input.profile.sizes[input.class],
    "--region", input.profile.region,
    "--ssh-keys", input.profile.sshKey,
    "--tag-names", `${SHARED_TAG},${runTag(input.runId)}`,
    "--user-data-file", input.userDataFile,
    "--droplet-agent=false",
    "--wait",
    "--output", "json",
  ];
  if (input.projectId) args.push("--project-id", input.projectId);
  return args;
}

export function firewallCreateArgs(runId: string, sshCidr: string): string[] {
  return [
    "compute", "firewall", "create",
    "--name", firewallName(runId),
    "--tag-names", runTag(runId),
    "--inbound-rules", `protocol:tcp,ports:22,address:${sshCidr}`,
    "--outbound-rules",
    "protocol:tcp,ports:all,address:0.0.0.0/0 protocol:udp,ports:all,address:0.0.0.0/0 protocol:icmp,address:0.0.0.0/0",
    "--output", "json",
  ];
}

export interface ParsedDroplet {
  id: string;
  name: string;
  publicIpv4?: string;
  tags?: string[];
  status?: string;
  createdAt?: string;
  sizeSlug?: string;
}

export function parseDroplets(stdout: string): ParsedDroplet[] {
  const rows = parseJsonArray(stdout);
  return rows.map((row) => {
    const id = row.id ?? row.ID;
    const name = row.name ?? row.Name;
    if ((typeof id !== "number" && typeof id !== "string") || typeof name !== "string" || name.length === 0) {
      throw new Error("doctl returned a droplet without an id and name");
    }
    const ipv4 = publicIpv4(row);
    const tags = Array.isArray(row.tags) ? row.tags.filter((tag): tag is string => typeof tag === "string") : [];
    const status = typeof row.status === "string" ? row.status : undefined;
    const createdAt = typeof row.created_at === "string" ? row.created_at : undefined;
    const sizeSlug = typeof row.size_slug === "string" ? row.size_slug : undefined;
    return {
      id: String(id),
      name,
      ...(ipv4 ? { publicIpv4: ipv4 } : {}),
      ...(tags.length > 0 ? { tags } : {}),
      ...(status ? { status } : {}),
      ...(createdAt ? { createdAt } : {}),
      ...(sizeSlug ? { sizeSlug } : {}),
    };
  });
}

export function parseNamedIds(stdout: string): Array<{ id: string; name: string }> {
  return parseJsonArray(stdout).flatMap((row) => {
    const id = row.id ?? row.ID;
    const name = row.name ?? row.Name;
    if ((typeof id !== "number" && typeof id !== "string") || typeof name !== "string") return [];
    return [{ id: String(id), name }];
  });
}

export function createDigitalOceanProvider(
  profile: DigitalOceanAccount,
  run: CommandRunner = exec,
): CloudProvider {
  let userDataFile: string | undefined;
  let projectId: string | undefined;
  return {
    name: "digitalocean",
    async open(input) {
      try {
        await doctl(profile, ["version"], run, 30_000, "doctl version");
        userDataFile = join(await mkdtemp(join(tmpdir(), "metabench-cloud-")), "cloud-init.yaml");
        await writeFile(userDataFile, workerCloudInit(), { mode: 0o600 });
        await ensureTag(profile, run, SHARED_TAG);
        await ensureTag(profile, run, runTag(input.runId));
        if (profile.project) projectId = await ensureProject(profile, run, profile.project);
        await doctl(profile, firewallCreateArgs(input.runId, input.sshCidr), run, 60_000, "firewall create");
      } catch (err) {
        await deleteRunResources(profile, run, input.runId, () => userDataFile, (path) => { userDataFile = path; }).catch(() => {});
        throw err;
      }
    },
    async create(input) {
      if (!userDataFile) throw new Error("DigitalOcean run is not open");
      const created = await doctl(
        profile,
        dropletCreateArgs({
          profile,
          runId: input.runId,
          benchmark: input.benchmark,
          class: input.class,
          userDataFile,
          ...(projectId ? { projectId } : {}),
        }),
        run,
        10 * 60_000,
        `droplet create ${input.benchmark}`,
      );
      const droplet = parseDroplets(created.stdout)[0];
      if (!droplet) throw new Error(`droplet create returned no droplet for ${input.benchmark}`);
      const publicIpv4 = droplet.publicIpv4 ?? await waitForIpv4(profile, run, droplet.id);
      return {
        id: droplet.id,
        name: droplet.name,
        host: publicIpv4,
        user: "root",
        identityFile: profile.identityFile,
      };
    },
    async list(runId) {
      const listed = await doctl(
        profile,
        ["compute", "droplet", "list", "--tag-name", runTag(runId), "--output", "json"],
        run,
        60_000,
        "droplet list",
      );
      return parseDroplets(listed.stdout).map((droplet) => ({
        id: droplet.id,
        name: droplet.name,
        host: droplet.publicIpv4 ?? "",
        user: "root",
        identityFile: profile.identityFile,
      }));
    },
    destroyRun(runId) {
      return deleteRunResources(profile, run, runId, () => userDataFile, (path) => { userDataFile = path; });
    },
  };
}

export async function assertIdentityFile(path: string): Promise<void> {
  try {
    await access(path);
  } catch {
    throw new Error(`SSH identity file not found: ${path}`);
  }
}

// Every droplet metabench created, across runs (the shared tag), with tags so
// callers can group by run.
export async function listMetabenchDroplets(
  profile: DigitalOceanAccount,
  run: CommandRunner = exec,
): Promise<ParsedDroplet[]> {
  const listed = await doctl(
    profile,
    ["compute", "droplet", "list", "--tag-name", SHARED_TAG, "--output", "json"],
    run,
    60_000,
    "droplet list",
  );
  return parseDroplets(listed.stdout);
}

// The per-run firewall pins SSH to the creator's /32; a reattach from a
// different public IP needs its own inbound rule appended.
export async function allowSshCidr(
  profile: DigitalOceanAccount,
  runId: string,
  sshCidr: string,
  run: CommandRunner = exec,
): Promise<void> {
  const cidr = parseSshCidr(sshCidr);
  if (!cidr) throw new Error("SSH access requires a public IPv4 address with /32");
  const listed = await doctl(
    profile,
    ["compute", "firewall", "list", "--output", "json"],
    run,
    60_000,
    "firewall list",
  );
  const firewall = parseNamedIds(listed.stdout).find((item) => item.name === firewallName(runId));
  if (!firewall) throw new Error(`No firewall named ${firewallName(runId)} for ${runId}`);
  const row = parseJsonArray(listed.stdout).find((item) => String(item.id ?? item.ID) === firewall.id);
  const rules = Array.isArray(row?.inbound_rules) ? row.inbound_rules : [];
  const alreadyAllowed = rules.some((rule: unknown) => {
    if (!rule || typeof rule !== "object") return false;
    const inbound = rule as { protocol?: unknown; ports?: unknown; sources?: { addresses?: unknown } };
    return inbound.protocol === "tcp" && inbound.ports === "22" &&
      Array.isArray(inbound.sources?.addresses) && inbound.sources.addresses.includes(cidr);
  });
  if (alreadyAllowed) return;
  await doctl(
    profile,
    [
      "compute", "firewall", "add-rules", firewall.id,
      "--inbound-rules", `protocol:tcp,ports:22,address:${cidr}`,
      "--output", "json",
    ],
    run,
    60_000,
    "firewall add-rules",
  );
}

// Concurrent failed probes share one refresh. Unchanged addresses never write
// firewall rules, and failed IP discovery is throttled too.
export function createSshCidrRefresher(input: {
  resolveCidr: () => Promise<string>;
  allowCidr: (cidr: string) => Promise<void>;
  initialCidr?: string;
  now?: () => number;
  intervalMs?: number;
  log?: (cidr: string) => void;
}): () => Promise<boolean> {
  let current = input.initialCidr;
  let pending: Promise<boolean> | undefined;
  let lastAttempt = Number.NEGATIVE_INFINITY;
  const now = input.now ?? Date.now;
  return () => {
    if (pending) return pending;
    if (now() - lastAttempt < (input.intervalMs ?? 30_000)) return Promise.resolve(false);
    lastAttempt = now();
    pending = (async () => {
      const cidr = parseSshCidr(await input.resolveCidr());
      if (!cidr) throw new Error("SSH access requires a public IPv4 address with /32");
      if (cidr === current) return false;
      await input.allowCidr(cidr);
      current = cidr;
      input.log?.(cidr);
      return true;
    })().finally(() => { pending = undefined; });
    return pending;
  };
}

async function waitForIpv4(profile: DigitalOceanAccount, run: CommandRunner, id: string): Promise<string> {
  for (let attempt = 1; attempt <= 12; attempt += 1) {
    const got = await doctl(
      profile,
      ["compute", "droplet", "get", id, "--output", "json"],
      run,
      60_000,
      "droplet get",
    );
    const ipv4 = parseDroplets(got.stdout)[0]?.publicIpv4;
    if (ipv4) return ipv4;
    await new Promise((resolveWait) => setTimeout(resolveWait, 5_000));
  }
  throw new Error(`droplet ${id} has no public IPv4`);
}

async function ensureTag(profile: DigitalOceanAccount, run: CommandRunner, tag: string): Promise<void> {
  const created = await run("doctl", [...["compute", "tag", "create", tag], "--context", profile.context], {
    timeoutMs: 30_000,
  });
  if (created.exitCode === 0 && !created.timedOut) return;
  if (isAlreadyThere(created)) return;
  throw commandError(`tag create ${tag}`, created);
}

async function ensureProject(profile: DigitalOceanAccount, run: CommandRunner, name: string): Promise<string> {
  const listed = await doctl(profile, ["projects", "list", "--output", "json"], run, 60_000, "projects list");
  const existing = parseNamedIds(listed.stdout).find((project) => project.name === name);
  if (existing) return existing.id;
  const created = await doctl(
    profile,
    ["projects", "create", "--name", name, "--purpose", "Service or API", "--environment", "Development", "--output", "json"],
    run,
    60_000,
    "projects create",
  );
  const project = parseNamedIds(created.stdout)[0];
  if (!project) throw new Error(`projects create returned no project for ${name}`);
  return project.id;
}

async function doctl(
  profile: DigitalOceanAccount,
  args: string[],
  run: CommandRunner,
  timeoutMs: number,
  what: string,
): Promise<ExecResult> {
  const result = await run("doctl", [...args, "--context", profile.context], { timeoutMs });
  if (result.exitCode !== 0 || result.timedOut) throw commandError(what, result);
  return result;
}

async function deleteRunResources(
  profile: DigitalOceanAccount,
  run: CommandRunner,
  runId: string,
  userDataFile: () => string | undefined,
  clearUserDataFile: (path: string | undefined) => void,
): Promise<void> {
  const errors: string[] = [];
  await ignoreMissing(
    doctl(
      profile,
      ["compute", "droplet", "delete", "--tag-name", runTag(runId), "--force"],
      run,
      3 * 60_000,
      "droplet delete",
    ),
    errors,
  );
  try {
    const listed = await doctl(
      profile,
      ["compute", "firewall", "list", "--output", "json"],
      run,
      60_000,
      "firewall list",
    );
    const firewall = parseNamedIds(listed.stdout).find((item) => item.name === firewallName(runId));
    if (firewall) {
      // Deleting the run's last droplet can make DO remove the firewall first;
      // an already-gone firewall is the desired end state.
      await ignoreMissing(
        doctl(
          profile,
          ["compute", "firewall", "delete", firewall.id, "--force"],
          run,
          60_000,
          "firewall delete",
        ),
        errors,
      );
    }
  } catch (err) {
    errors.push(err instanceof Error ? err.message : String(err));
  }
  await ignoreMissing(
    doctl(profile, ["compute", "tag", "delete", runTag(runId), "--force"], run, 60_000, "tag delete"),
    errors,
  );
  const userData = userDataFile();
  if (userData) {
    await rm(dirname(userData), { recursive: true, force: true });
    clearUserDataFile(undefined);
  }
  if (errors.length > 0) {
    throw new Error(`DigitalOcean cleanup for ${runId} failed:\n${errors.join("\n")}`);
  }
}

async function ignoreMissing(pending: Promise<ExecResult>, errors: string[]): Promise<void> {
  try {
    await pending;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (/not found|could not find|404|no droplet|unable to find/i.test(message)) return;
    errors.push(message);
  }
}

function isAlreadyThere(result: ExecResult): boolean {
  return /already exists|already been taken|conflict|status code 409|status code 422/i.test(`${result.stderr}\n${result.stdout}`);
}

function commandError(what: string, result: ExecResult): Error {
  const detail = result.stderr.trim() || result.stdout.trim();
  return new Error(
    `${what} failed (exit ${result.exitCode ?? "signal"}, timedOut=${result.timedOut})${detail ? `: ${detail}` : ""}`,
  );
}

function parseJsonArray(stdout: string): Array<Record<string, unknown>> {
  const trimmed = stdout.trim();
  if (!trimmed) return [];
  let value: unknown;
  try {
    value = JSON.parse(trimmed);
  } catch {
    throw new Error("doctl returned non-JSON output");
  }
  const rows = Array.isArray(value) ? value : [value];
  return rows.filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === "object" && !Array.isArray(row));
}

function publicIpv4(row: Record<string, unknown>): string | undefined {
  const networks = row.networks;
  if (!networks || typeof networks !== "object" || Array.isArray(networks)) return undefined;
  const v4 = (networks as { v4?: unknown }).v4;
  if (!Array.isArray(v4)) return undefined;
  for (const entry of v4) {
    if (!entry || typeof entry !== "object") continue;
    const address = (entry as { ip_address?: unknown; type?: unknown }).ip_address;
    const type = (entry as { type?: unknown }).type;
    if (type === "public" && typeof address === "string" && address.length > 0) return address;
  }
  return undefined;
}

async function readJson(path: string): Promise<Record<string, unknown>> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(path, "utf8"));
  } catch (err) {
    throw new Error(`Failed to read DigitalOcean profile ${path}: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`DigitalOcean profile ${path} must be a JSON object`);
  }
  return parsed as Record<string, unknown>;
}

function mergeProfile(base: Record<string, unknown>, overlay: Record<string, unknown>): Record<string, unknown> {
  const baseSizes = isRecord(base.sizes) ? base.sizes : {};
  const overlaySizes = isRecord(overlay.sizes) ? overlay.sizes : {};
  return { ...base, ...overlay, sizes: { ...baseSizes, ...overlaySizes } };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}
