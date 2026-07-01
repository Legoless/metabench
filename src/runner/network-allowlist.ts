// Pure helpers that turn a resolved network policy + the configured harness into
// the concrete egress allowlist handed to the proxy container. Kept side-effect
// free so the host-selection logic is unit-tested without docker.
import type { ResolvedNetworkPolicy } from "../benchmarks/manifest.js";
import { loadHarnessProfileSync, userHarnessHomeDir, type LoadedUserHarness } from "../adapters/user-harness.js";

// Model / auth API hosts the supported harnesses contact. A "model-apis" run
// allows all of these (cheap superset) so the common path works without
// inspecting which provider is configured.
export const MODEL_API_HOSTS: readonly string[] = [
  // Anthropic (Claude Code): Messages API + OAuth/console identity path.
  "api.anthropic.com",
  "platform.claude.com",
  "claude.ai",
  // OpenAI / Codex: API-billing host + ChatGPT-plan host + OAuth.
  "api.openai.com",
  "chatgpt.com",
  "auth.openai.com",
  // opencode providers.
  "openrouter.ai",
  "generativelanguage.googleapis.com",
  "models.dev", // opencode model catalog, fetched at startup
  "api.groq.com",
  "api.x.ai",
  "api.mistral.ai",
  "api.deepseek.com",
  "api.cerebras.ai",
  "api.together.xyz",
  "api.fireworks.ai",
];

// Package registries a task's build may fetch from during the (networked) agent
// phase. Included in "model-apis" by the PERMISSIVE default, since the grading
// sandbox is --network=none so any dependency must be pulled here or prebaked.
export const PACKAGE_REGISTRY_HOSTS: readonly string[] = [
  "registry.npmjs.org",
  "pypi.org",
  "files.pythonhosted.org",
  "crates.io",
  "static.crates.io",
  "github.com",
  "codeload.github.com",
  "objects.githubusercontent.com",
  "raw.githubusercontent.com",
  "proxy.golang.org",
];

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

// The model host(s) the configured harness actually calls, given its detected
// auth mode. This is the safety net for "none" + explicit allow, and a small
// extra union for "model-apis" (covers a custom base-URL host not in the baseline).
export function defaultAllowFor(harness: string, env: NodeJS.ProcessEnv): string[] {
  const hosts: string[] = [];
  const profile = loadHarnessProfileSync(harness);
  // A custom harness declares its own model hosts (it could call any provider);
  // without them a restricted-network custom run has no default egress.
  if (profile?.manifest.type === "custom") {
    hosts.push(...(profile.manifest.custom?.allowHosts ?? []));
    return hosts;
  }
  const family = harnessFamily(harness, profile);
  const hasProfileHome = profile ? Boolean(userHarnessHomeDir(profile.manifest)) : false;
  if (family === "claude-code") {
    hosts.push(hostOf(env.ANTHROPIC_BASE_URL) ?? "api.anthropic.com");
    if (env.CLAUDE_CODE_OAUTH_TOKEN || hasProfileHome) hosts.push("platform.claude.com", "claude.ai");
  } else if (family === "codex") {
    // ChatGPT-plan token routes model calls to chatgpt.com, NOT api.openai.com.
    if (env.CODEX_ACCESS_TOKEN && !env.OPENAI_API_KEY) hosts.push("chatgpt.com", "auth.openai.com");
    else if (hasProfileHome && !env.OPENAI_API_KEY) hosts.push("api.openai.com", "chatgpt.com", "auth.openai.com");
    else hosts.push("api.openai.com");
  } else if (family === "opencode") {
    for (const [key, host] of Object.entries(OPENCODE_PROVIDER_HOST)) {
      if (env[key]) hosts.push(host);
    }
    if (hasProfileHome && hosts.length === 0) hosts.push(...MODEL_API_HOSTS);
    hosts.push("models.dev");
    const base = hostOf(env.OPENAI_BASE_URL) ?? hostOf(env.ANTHROPIC_BASE_URL);
    if (base) hosts.push(base);
  }
  return hosts;
}

function harnessFamily(
  harness: string,
  profile?: LoadedUserHarness,
): "claude-code" | "codex" | "opencode" | undefined {
  // custom is handled by the caller (its own allowHosts); it has no CLI family.
  if (profile) return profile.manifest.type === "custom" ? undefined : profile.manifest.type;
  if (harness.startsWith("claude-code")) return "claude-code";
  if (harness.startsWith("codex")) return "codex";
  if (harness.startsWith("opencode")) return "opencode";
  return undefined;
}

// Build the concrete allowlist for a restricted run. "model-apis" is the
// permissive superset (model + registries + harness defaults + policy.allow);
// "none" allows only what the policy explicitly lists. policy.deny always wins.
export function buildAllowlist(
  policy: ResolvedNetworkPolicy,
  harness: string,
  env: NodeJS.ProcessEnv,
): string[] {
  const set = new Set<string>();
  if (policy.mode === "model-apis") {
    for (const h of MODEL_API_HOSTS) set.add(h);
    for (const h of PACKAGE_REGISTRY_HOSTS) set.add(h);
    for (const h of defaultAllowFor(harness, env)) set.add(h);
  }
  for (const h of policy.allow) set.add(h.trim().toLowerCase());
  for (const h of policy.deny) set.delete(h.trim().toLowerCase());
  return [...set].filter(Boolean).sort();
}
