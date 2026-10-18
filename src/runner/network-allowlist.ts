// Pure helpers that turn a resolved network policy + the configured harness into
// the concrete egress allowlist handed to the proxy container. Kept side-effect
// free so the host-selection logic is unit-tested without docker.
import type { ResolvedNetworkPolicy } from "../benchmarks/manifest.js";
import {
  DEFAULT_ALLOW_HOSTS_BY_HARNESS,
  loadHarnessProfileSync,
  type LoadedUserHarness,
} from "../adapters/user-harness.js";

// opencode provider env var -> the host its model API uses.
const OPENCODE_PROVIDER_HOST: Record<string, string> = {
  OPENAI_API_KEY: "api.openai.com",
  ANTHROPIC_API_KEY: "api.anthropic.com",
  OPENROUTER_API_KEY: "openrouter.ai",
  GEMINI_API_KEY: "generativelanguage.googleapis.com",
  GOOGLE_GENERATIVE_AI_API_KEY: "generativelanguage.googleapis.com",
  GROQ_API_KEY: "api.groq.com",
  XAI_API_KEY: "api.x.ai",
  MISTRAL_API_KEY: "api.mistral.ai",
  DEEPSEEK_API_KEY: "api.deepseek.com",
  CEREBRAS_API_KEY: "api.cerebras.ai",
  TOGETHER_API_KEY: "api.together.xyz",
  FIREWORKS_API_KEY: "api.fireworks.ai",
};

// Extract a bare host from a URL or host string (e.g. an ANTHROPIC_BASE_URL).
function hostOf(value: string | undefined): string | undefined {
  const v = value?.trim();
  if (!v) return undefined;
  try {
    return new URL(v.includes("://") ? v : `https://${v}`).hostname || undefined;
  } catch {
    return undefined;
  }
}

function kimiProviderHost(providerType: string | undefined): string | undefined {
  switch (providerType?.trim().toLowerCase()) {
    case "anthropic":
      return "api.anthropic.com";
    case "openai":
      return "api.openai.com";
    case "kimi":
      return "api.moonshot.ai";
    default:
      return undefined;
  }
}

function kimiModelHost(env: NodeJS.ProcessEnv, profile?: LoadedUserHarness): string | undefined {
  const explicit = hostOf(env.KIMI_MODEL_BASE_URL);
  if (explicit) return explicit;
  const envProvider = kimiProviderHost(env.KIMI_MODEL_PROVIDER_TYPE);
  if (envProvider) return envProvider;
  const profileBase = hostOf(profile?.manifest.baseUrl);
  if (profileBase) return profileBase;
  return kimiProviderHost(profile?.manifest.providerType) ?? "api.moonshot.ai";
}

// The model host(s) the configured harness actually calls, given its detected
// auth mode. Harness profile allowHosts are the default for network:model-apis;
// env-derived hosts cover custom base URLs and legacy profiles without allowHosts.
export function defaultAllowFor(harness: string, env: NodeJS.ProcessEnv): string[] {
  const hosts: string[] = [];
  const profile = loadHarnessProfileSync(harness, { ...process.env, ...env });
  hosts.push(...(profile?.manifest.allowHosts ?? []));
  // A custom harness declares its own model hosts (it could call any provider);
  // without them a restricted-network custom run has no default egress.
  if (profile?.manifest.type === "custom") {
    return cleanHosts(hosts);
  }
  const family = harnessFamily(harness, profile);
  if (hosts.length > 0) {
    if (family === "claude-code" || family === "opencode") {
      const anthropicBase = hostOf(env.ANTHROPIC_BASE_URL);
      if (anthropicBase) hosts.push(anthropicBase);
    }
    if (family === "codex" || family === "opencode") {
      const openaiBase = hostOf(env.OPENAI_BASE_URL);
      if (openaiBase) hosts.push(openaiBase);
    }
    if (family === "kimicode") {
      const kimiBase = kimiModelHost(env, profile);
      if (kimiBase) hosts.push(kimiBase);
    }
    return cleanHosts(hosts);
  }
  if (family === "antigravity") {
    hosts.push(...DEFAULT_ALLOW_HOSTS_BY_HARNESS.antigravity);
  } else if (family === "claude-code") {
    hosts.push(hostOf(env.ANTHROPIC_BASE_URL) ?? "api.anthropic.com");
    if (env.CLAUDE_CODE_OAUTH_TOKEN) hosts.push("platform.claude.com", "claude.ai");
  } else if (family === "codex") {
    // ChatGPT-plan token routes model calls to chatgpt.com, NOT api.openai.com.
    if (env.CODEX_ACCESS_TOKEN && !env.OPENAI_API_KEY) hosts.push("chatgpt.com", "auth.openai.com");
    else hosts.push("api.openai.com");
  } else if (family === "grok") {
    hosts.push(...DEFAULT_ALLOW_HOSTS_BY_HARNESS.grok);
  } else if (family === "kimicode") {
    hosts.push(kimiModelHost(env, profile) ?? "api.moonshot.ai");
  } else if (family === "musecode") {
    hosts.push(...DEFAULT_ALLOW_HOSTS_BY_HARNESS.musecode);
  } else if (family === "opencode") {
    let detectedProvider = false;
    for (const [key, host] of Object.entries(OPENCODE_PROVIDER_HOST)) {
      if (env[key]) {
        hosts.push(host);
        detectedProvider = true;
      }
    }
    if (!detectedProvider) hosts.push(...DEFAULT_ALLOW_HOSTS_BY_HARNESS.opencode);
    // OpenCode 2 fetches https://models.opencode.ai/api.json at startup.
    // models.dev remains for the older catalog.
    hosts.push("models.opencode.ai", "models.dev");
    const base = hostOf(env.OPENAI_BASE_URL) ?? hostOf(env.ANTHROPIC_BASE_URL);
    if (base) hosts.push(base);
  }
  return cleanHosts(hosts);
}

function harnessFamily(
  harness: string,
  profile?: LoadedUserHarness,
): "antigravity" | "claude-code" | "codex" | "grok" | "kimicode" | "musecode" | "opencode" | undefined {
  // custom is handled by the caller (its own allowHosts); it has no CLI family.
  if (profile) return profile.manifest.type === "custom" ? undefined : profile.manifest.type;
  if (harness.startsWith("antigravity")) return "antigravity";
  if (harness.startsWith("claude-code")) return "claude-code";
  if (harness.startsWith("codex")) return "codex";
  if (harness.startsWith("grok")) return "grok";
  if (harness.startsWith("kimicode")) return "kimicode";
  if (harness.startsWith("musecode")) return "musecode";
  if (harness.startsWith("opencode")) return "opencode";
  return undefined;
}

function cleanHosts(hosts: string[]): string[] {
  return [...new Set(hosts.map((h) => h.trim().toLowerCase()).filter(Boolean))];
}

// Build the concrete allowlist for a restricted run. "model-apis" is the
// harness model/auth hosts plus policy.allow;
// "none" allows only what the policy explicitly lists. policy.deny always wins.
export function buildAllowlist(
  policy: ResolvedNetworkPolicy,
  harness: string,
  env: NodeJS.ProcessEnv,
): string[] {
  const set = new Set<string>();
  if (policy.mode === "model-apis") {
    for (const h of defaultAllowFor(harness, env)) set.add(h);
  }
  for (const h of policy.allow) set.add(h.trim().toLowerCase());
  for (const h of policy.deny) set.delete(h.trim().toLowerCase());
  return [...set].filter(Boolean).sort();
}
