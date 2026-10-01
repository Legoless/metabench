import { randomBytes } from "node:crypto";
import type { MachineClass } from "../benchmarks/manifest.js";

export interface PlanBenchmark {
  slug: string;
  class: MachineClass;
}

export interface CloudShard {
  benchmark: string;
  class: MachineClass;
  harnesses: string[];
  agentTimeoutMs: number;
  judgeTimeoutMs: number;
}

// One machine per benchmark. Harness order rotates by shard index so a fleet
// does not open every provider account on the same harness at once. Shard 0
// keeps the caller's order.
export function planShards(
  benchmarks: readonly PlanBenchmark[],
  harnesses: readonly string[],
): Array<Omit<CloudShard, "agentTimeoutMs" | "judgeTimeoutMs">> {
  const ordered = [...benchmarks].sort((a, b) => a.slug.localeCompare(b.slug));
  return ordered.map((benchmark, index) => ({
    benchmark: benchmark.slug,
    class: benchmark.class,
    harnesses: rotate(harnesses, index),
  }));
}

export function rotate<T>(items: readonly T[], offset: number): T[] {
  if (items.length === 0) return [];
  const shift = ((offset % items.length) + items.length) % items.length;
  return [...items.slice(shift), ...items.slice(0, shift)];
}

// `mb` plus a base36 timestamp. Tags and Droplet names only allow a small
// alphabet, and `cloud destroy <run-id>` rejects anything else.
export function createCloudRunId(now = Date.now(), entropy = randomBytes(2).toString("hex")): string {
  return `mb${now.toString(36)}${entropy}`;
}

export function isCloudRunId(value: string): boolean {
  return /^mb[a-z0-9]+$/.test(value);
}

export function parseCloudRepeats(raw: unknown): number | undefined {
  if (raw === undefined) return 1;
  const value = Number(String(raw).trim());
  if (!Number.isInteger(value) || value < 1 || value > 100) return undefined;
  return value;
}

// Agent and judge timeouts are serial on one machine. The setup allowance
// covers npm ci, base-image pulls, and the benchmark image build.
export function fleetDeadlineMs(input: {
  repeats: number;
  harnessCount: number;
  agentTimeoutMs: number;
  judgeTimeoutMs: number;
  setupMs?: number;
}): number {
  const grading = input.repeats * input.harnessCount * (input.agentTimeoutMs + input.judgeTimeoutMs);
  return grading + (input.setupMs ?? 45 * 60_000);
}

const PUBLIC_OCTET = /^(?:25[0-5]|2[0-4]\d|1?\d?\d)$/;

// Reject loopback, link-local, multicast, and RFC1918. A firewall opened on
// one of those would not be reachable from this machine's real egress address.
export function parsePublicIpv4(raw: string): string | undefined {
  const text = raw.trim();
  const parts = text.split(".");
  if (parts.length !== 4 || parts.some((part) => !PUBLIC_OCTET.test(part))) return undefined;
  const octets = parts.map((part) => Number(part));
  const a = octets[0]!;
  const b = octets[1]!;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return undefined;
  if (a === 172 && b >= 16 && b <= 31) return undefined;
  if (a === 192 && b === 168) return undefined;
  if (a === 169 && b === 254) return undefined;
  return parts.join(".");
}

export function parseSshCidr(raw: string): string | undefined {
  const trimmed = raw.trim();
  const slash = trimmed.lastIndexOf("/");
  if (slash === -1) return undefined;
  const ip = parsePublicIpv4(trimmed.slice(0, slash));
  if (!ip || trimmed.slice(slash + 1) !== "32") return undefined;
  return `${ip}/32`;
}
