import { ClaudeCodeAdapter, type ClaudeCodeAdapterOptions } from "./claude-code.js";
import { EchoAdapter } from "./echo.js";
import type { HarnessAdapter } from "./types.js";

export interface AdapterOptions {
  model?: string;
}

export type AdapterFactory = (opts: AdapterOptions) => HarnessAdapter;

const registry = new Map<string, AdapterFactory>();
registry.set("echo", () => new EchoAdapter());
registry.set("claude-code", (opts: AdapterOptions) => {
  const ccOpts: ClaudeCodeAdapterOptions = {};
  if (opts.model) ccOpts.model = opts.model;
  return new ClaudeCodeAdapter(ccOpts);
});

export function registerAdapter(name: string, factory: AdapterFactory): void {
  registry.set(name, factory);
}

export function getAdapter(name: string, opts: AdapterOptions = {}): HarnessAdapter {
  const factory = registry.get(name);
  if (!factory) {
    const available = [...registry.keys()].join(", ");
    throw new Error(`Unknown harness "${name}". Available: ${available}`);
  }
  return factory(opts);
}

export function listAdapters(): string[] {
  return [...registry.keys()];
}
