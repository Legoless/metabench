import { HarnessExecutionSettingsSchema, type HarnessEffort, type HarnessExecutionSettings } from "../results/schema.js";
import type { HarnessAdapter } from "./types.js";

export function requireEffort(value: unknown, allowed: readonly string[], harness: string): HarnessEffort {
  if (typeof value !== "string" || !allowed.includes(value)) {
    throw new Error(`Missing or invalid effort setting for ${harness}; configure an explicit supported effort.`);
  }
  return value as HarnessEffort;
}

export function readCliOption(args: readonly string[] | undefined, flag: string, harness: string, allowOverride = false, allowedValues?: readonly string[]): string | undefined {
  let result: string | undefined;
  for (let index = 0; index < (args?.length ?? 0); index++) {
    const arg = args![index]!;
    if (arg === "--") break;
    if (arg !== flag && !arg.startsWith(`${flag}=`)) continue;
    const value = arg === flag ? args![++index] : arg.slice(flag.length + 1);
    if (!value || value.startsWith("--") || (!allowOverride && result !== undefined && result !== value)) {
      throw new Error(`Missing or invalid effort setting for ${harness}; check ${flag}.`);
    }
    if (allowedValues) requireEffort(value, allowedValues, harness);
    result = value;
  }
  return result;
}

export function requireAdapterSettings(adapter: HarnessAdapter): HarnessExecutionSettings {
  const parsed = HarnessExecutionSettingsSchema.safeParse(adapter.settings);
  if (!parsed.success) throw new Error(`Missing or invalid effort setting for ${adapter.name}.`);
  return parsed.data;
}
