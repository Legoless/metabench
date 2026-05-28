import { execFileSync } from "node:child_process";
import { arch, cpus, platform } from "node:os";

export interface HostInfo {
  os: string;
  arch: string;
  cpu: string;
  cores: number;
}

let cached: HostInfo | undefined;

export function hostInfo(): HostInfo {
  if (cached) return cached;
  const c = cpus();
  const cpuModel = c[0]?.model ?? "unknown";
  cached = {
    os: platform(),
    arch: arch(),
    cpu: detectCpuBrand() ?? cpuModel,
    cores: c.length,
  };
  return cached;
}

function detectCpuBrand(): string | undefined {
  if (platform() === "darwin") {
    try {
      return execFileSync("sysctl", ["-n", "machdep.cpu.brand_string"], { encoding: "utf8" }).trim();
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export function generateRunId(): string {
  const now = new Date();
  const pad = (n: number, w = 2): string => String(n).padStart(w, "0");
  const ts =
    `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}` +
    `-${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`;
  const rand = Math.random().toString(16).slice(2, 8);
  return `${ts}-${rand}`;
}
