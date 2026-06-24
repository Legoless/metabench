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
 * Extract a metabench completion contract from an agent's final message text.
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
      ("success" in parsed || "outputs" in parsed || "runCommand" in parsed)
    ) {
      errors.push(
        `completion JSON failed schema validation: ${JSON.stringify(result.error.issues)}`,
      );
    }
  }

  errors.push("no JSON block matched metabench completion contract");
  return { errors };
}

/**
 * Render the contract requirement section appended to harness prompts.
 * Keep benchmark prompt.md files task-only; the runner composes this at runtime.
 */
export function completionPromptSection(example: CompletionContract, benchmarkRunCommand?: string): string {
  const json = JSON.stringify(example, null, 2);
  const lines = [
    "## Completion contract (required)",
    "",
    "When you are done, your **final assistant message** must end with a fenced",
    "`json` block matching this exact shape. Metabench parses this block to know",
    "whether the harness succeeded, which outputs to verify, and which command to",
    "run when the benchmark did not already specify one. Narrative claims are ignored.",
    "",
    "```json",
    json,
    "```",
    "",
    "Every declared output must exist on disk in the workspace and must have been",
    "added or modified by you.",
  ];
  if (benchmarkRunCommand) {
    lines.push(
      "",
      "Metabench already has this benchmark runCommand:",
      "",
      "```sh",
      benchmarkRunCommand,
      "```",
      "",
      "Do not include `runCommand` in your final JSON; Metabench will run the",
      "benchmark-provided command in a clean grading stage.",
    );
  } else {
    lines.push(
      "",
      "Because this benchmark did not specify a runCommand, include `runCommand`",
      "in your final JSON. It must be the exact shell command Metabench should run",
      "in a clean Docker grading stage after your outputs exist.",
    );
  }
  lines.push(
    "",
    "Missing or invalid contracts cause the run to be marked `agent_error` and skip testing.",
    "",
  );
  return lines.join("\n");
}

export function completionContractExample(
  expectedOutputs: string[],
  includeRunCommand: boolean,
): CompletionContract {
  return {
    success: true,
    outputs: expectedOutputs,
    ...(includeRunCommand ? { runCommand: "judge/run.sh {{workspace}}" } : {}),
  };
}

export function composeHarnessPrompt(
  prompt: string,
  example: CompletionContract,
  benchmarkRunCommand?: string,
): string {
  const contract = completionPromptSection(example, benchmarkRunCommand).trimEnd();
  const separator = prompt.length === 0 ? "" : prompt.endsWith("\n") ? "\n" : "\n\n";
  return `${prompt}${separator}${contract}\n`;
}
