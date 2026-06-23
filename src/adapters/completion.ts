import { z } from "zod";

export const ImplementationSchema = z.object({
  language: z.string().min(1),
  file: z.string().min(1),
  symbol: z.string().optional(),
  module: z.string().optional(),
  description: z.string().optional(),
});

export const CompletionContractSchema = z.object({
  schema: z.literal("metabench/completion/v1"),
  implementations: z.array(ImplementationSchema).min(1),
  notes: z.string().optional(),
});

export type CompletionContract = z.infer<typeof CompletionContractSchema>;
export type ImplementationClaim = z.infer<typeof ImplementationSchema>;

export interface CompletionParse {
  contract?: CompletionContract;
  raw?: string;
  errors: string[];
}

/**
 * Extract a metabench/completion/v1 contract from an agent's final message text.
 *
 * Tolerant of:
 *   - fenced ```json ... ``` blocks (last one wins)
 *   - fenced ``` ... ``` blocks without language tag
 *   - whole-message JSON (no fence)
 *
 * Returns the parsed contract plus the raw text that was parsed, or any
 * validation errors. Always returns; never throws.
 */
export function parseCompletionFromText(text: string): CompletionParse {
  const errors: string[] = [];
  if (!text || text.length === 0) {
    errors.push("agent produced no final message text");
    return { errors };
  }

  const candidates: string[] = [];
  const fenceRegex = /```(?:json)?\s*\n([\s\S]*?)```/g;
  let m: RegExpExecArray | null;
  while ((m = fenceRegex.exec(text)) !== null) {
    candidates.push(m[1]!.trim());
  }
  const trimmed = text.trim();
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    candidates.push(trimmed);
  }
  if (candidates.length === 0) {
    errors.push("no JSON block found in agent's final message");
    return { errors };
  }

  // Try candidates in reverse order — the LAST JSON block in the message is
  // most likely the completion contract, by prompt convention.
  for (let i = candidates.length - 1; i >= 0; i--) {
    const raw = candidates[i]!;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      continue;
    }
    const result = CompletionContractSchema.safeParse(parsed);
    if (result.success) {
      return { contract: result.data, raw, errors };
    }
    // If it looks like an attempt at our schema, record the validation error.
    if (
      parsed &&
      typeof parsed === "object" &&
      (parsed as Record<string, unknown>).schema === "metabench/completion/v1"
    ) {
      errors.push(
        `completion JSON failed schema validation: ${JSON.stringify(result.error.issues)}`,
      );
    }
  }

  errors.push("no JSON block matched metabench/completion/v1 schema");
  return { errors };
}

/**
 * Render the contract requirement section appended to harness prompts.
 * Keep benchmark prompt.md files task-only; the runner composes this at runtime.
 */
export function completionPromptSection(example: CompletionContract): string {
  const json = JSON.stringify(example, null, 2);
  return [
    "## Completion contract (required)",
    "",
    "When you are done, your **final assistant message** must end with a fenced",
    "`json` block matching this exact schema. Metabench parses this block to know",
    "which files to test — narrative claims are ignored.",
    "",
    "```json",
    json,
    "```",
    "",
    "Every declared `file` must exist on disk in the workspace and must have been",
    "added or modified by you. Missing or invalid contracts cause the run to be",
    "marked `agent_error` and skip testing.",
    "",
  ].join("\n");
}

export function completionContractExample(language: string, files: string[]): CompletionContract {
  return {
    schema: "metabench/completion/v1",
    implementations: files.map((file) => ({ language, file })),
  };
}

export function composeHarnessPrompt(prompt: string, example: CompletionContract): string {
  const contract = completionPromptSection(example).trimEnd();
  const separator = prompt.length === 0 ? "" : prompt.endsWith("\n") ? "\n" : "\n\n";
  return `${prompt}${separator}${contract}\n`;
}
