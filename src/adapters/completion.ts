import { z } from "zod";

export const CompletionContractSchema = z
  .object({
    success: z.boolean(),
    error: z.string().min(1).optional(),
    outputs: z.array(z.string().min(1)),
    runCommand: z.string().min(1).optional(),
  })
  .refine((c) => c.success || !!c.error, {
    message: "error is required when success is false",
    path: ["error"],
  })
  .refine((c) => !c.success || c.outputs.length > 0, {
    message: "outputs must be non-empty when success is true",
    path: ["outputs"],
  });

export type CompletionContract = z.infer<typeof CompletionContractSchema>;

export interface CompletionParse {
  contract?: CompletionContract;
  raw?: string;
  errors: string[];
}

/**
 * Extract a Metabench completion contract from an agent's final message text.
 *
 * Tolerant of:
 *   - fenced ```json ... ``` blocks (last one wins)
 *   - fenced ``` ... ``` blocks with any language tag (```python, ```sh, …)
 *     so a code fence before the contract does not mis-pair the fences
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
  // Accept any info string (```json, ```python, bare ```). Anchoring only on
  // ```json mis-paired the fences whenever a language-tagged code block
  // preceded the contract, dropping a valid final JSON block.
  const fenceRegex = /```[^\n`]*\n([\s\S]*?)```/g;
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
      ("success" in parsed || "outputs" in parsed || "runCommand" in parsed)
    ) {
      errors.push(
        `completion JSON failed schema validation: ${JSON.stringify(result.error.issues)}`,
      );
    }
  }

  errors.push("no JSON block matched Metabench completion contract");
  return { errors };
}

/**
 * Render the contract requirement section appended to harness prompts.
 * Keep benchmark prompt.md files task-only; the runner composes this at runtime.
 */
export function completionPromptSection(example: CompletionContract, _benchmarkRunCommand?: string): string {
  const json = JSON.stringify(example, null, 2);
  const lines = [
    "## Completion contract (required)",
    "",
    "When you are done, your **final assistant message** must end with a fenced",
    "`json` block matching this exact shape. Metabench parses this block to know",
    "whether the harness succeeded and which outputs to verify. Narrative claims are ignored.",
    "",
    "```json",
    json,
    "```",
    "",
    "Every declared output must exist on disk in the workspace and must have been",
    "added or modified by you.",
    "",
    "Do not include `runCommand`; benchmarks always use Metabench's isolated",
    "respond and judge stages.",
  ];
  lines.push(
    "",
    "Missing or invalid contracts mark the run `agent_error`; any surviving declared outputs are still tested.",
    "",
  );
  return lines.join("\n");
}

export function completionContractExample(outputFiles: string[]): CompletionContract {
  return {
    success: true,
    outputs: outputFiles,
  };
}

export function composeHarnessPrompt(
  prompt: string,
  example: CompletionContract,
  _benchmarkRunCommand?: string,
): string {
  const contract = completionPromptSection(example).trimEnd();
  const separator = prompt.length === 0 ? "" : prompt.endsWith("\n") ? "\n" : "\n\n";
  return `${prompt}${separator}${contract}\n`;
}
