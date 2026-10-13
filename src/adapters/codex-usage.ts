import { constants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { AdapterModelUsage } from "./types.js";

interface UsageCounters {
  tokensIn: number;
  tokensOut: number;
  cacheReadTokens: number;
  reasoningTokens: number;
}

export interface CodexResponseUsage extends UsageCounters {
  threadId: string;
  turnId: string;
  responseId: string;
  modelId?: string;
}

export interface CodexNativeUsage {
  schema: "metabench/codex-usage/v1";
  mainThreadId?: string;
  responses: CodexResponseUsage[];
  main: UsageCounters;
  children: UsageCounters;
  models: AdapterModelUsage[];
  mainResponses: number;
  usageComplete: boolean;
  issues: string[];
}

interface Rollout {
  metadataSeen: boolean;
  threadId?: string;
  parentThreadId?: string;
  models: Map<string, string>;
  startedTurns: Set<string>;
  completedTurns: Set<string>;
  responses: CodexResponseUsage[];
}

const MAX_LINE_BYTES = 1024 * 1024;
const MAX_RECORDS = 100_000;
const MAX_FILES = 10_000;
const emptyUsage = (): UsageCounters => ({ tokensIn: 0, tokensOut: 0, cacheReadTokens: 0, reasoningTokens: 0 });
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const identifier = (value: unknown): string | undefined =>
  typeof value === "string" && value.length <= 256 && /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/.test(value) ? value : undefined;
const counter = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function addUsage(target: UsageCounters, usage: UsageCounters): void {
  target.tokensIn += usage.tokensIn;
  target.tokensOut += usage.tokensOut;
  target.cacheReadTokens += usage.cacheReadTokens;
  target.reasoningTokens += usage.reasoningTokens;
}

// Keep line buffering bounded: native rollouts also contain large tool output
// and prompts. Only small metadata/usage records are needed for accounting.
async function readLines(path: string, line: (value: string) => void, issue: (value: string) => void): Promise<void> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    if (!(await file.stat()).isFile()) {
      issue("non_regular_rollout");
      return;
    }
    const decoder = new StringDecoder("utf8");
    let buffered = "";
    let oversized = false;
    for await (const chunk of file.createReadStream({ autoClose: false, highWaterMark: 64 * 1024 })) {
      const text = decoder.write(chunk);
      let start = 0;
      for (;;) {
        const newline = text.indexOf("\n", start);
        const fragment = text.slice(start, newline < 0 ? undefined : newline);
        if (!oversized) {
          if (buffered.length + fragment.length > MAX_LINE_BYTES) {
            buffered = "";
            oversized = true;
            issue("oversized_rollout_record");
          } else buffered += fragment;
        }
        if (newline < 0) break;
        if (!oversized && buffered.trim()) line(buffered);
        buffered = "";
        oversized = false;
        start = newline + 1;
      }
    }
    buffered += decoder.end();
    if (buffered.trim() && !oversized) {
      // A process killed mid-write can leave an invalid tail; valid JSON without
      // a final newline is still a completed usage record.
      line(buffered);
    }
  } finally {
    await file.close();
  }
}

/** Recover individual completed model responses before isolated CODEX_HOME is removed.
 * Cumulative token_count/turn/thread checkpoints are deliberately never added:
 * forked subagents inherit those counters and copy ancestor rollout records.
 */
export async function readCodexNativeUsage(home: string, options: {
  mainThreadId?: string;
  defaultModel?: string;
} = {}): Promise<CodexNativeUsage> {
  const issues = new Set<string>();
  const issue = (value: string): void => { issues.add(value); };
  const rollouts: Rollout[] = [];
  let records = 0;
  let metadataRecords = 0;
  let files = 0;
  const visit = async (directory: string, depth = 0): Promise<void> => {
    if (depth > 8) { issue("rollout_directory_limit"); return; }
    try {
      const info = await lstat(directory);
      if (info.isSymbolicLink() || !info.isDirectory()) { issue("unsafe_rollout_directory"); return; }
      const entries = await readdir(directory, { withFileTypes: true });
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (files >= MAX_FILES) { issue("rollout_file_limit"); return; }
        const path = join(directory, entry.name);
        if (entry.isSymbolicLink()) { issue("symlink_rollout"); continue; }
        if (entry.isDirectory()) { await visit(path, depth + 1); continue; }
        if (!entry.name.startsWith("rollout-") || !entry.name.endsWith(".jsonl")) continue;
        if (!entry.isFile()) { issue("non_regular_rollout"); continue; }
        files++;
        const rollout: Rollout = { metadataSeen: false, models: new Map(), startedTurns: new Set(),
          completedTurns: new Set(), responses: [] };
        rollouts.push(rollout);
        try {
          await readLines(path, (line) => {
            let record: unknown;
            try { record = JSON.parse(line); } catch { issue("malformed_rollout_record"); return; }
            if (!isRecord(record) || !isRecord(record.payload)) return;
            const payload = record.payload;
            if (record.type === "session_meta" && !rollout.metadataSeen) {
              rollout.metadataSeen = true;
              rollout.threadId = identifier(payload.id);
              if (!rollout.threadId) issue("missing_thread_id");
              const source = payload.source;
              const subagent = isRecord(source) ? source.subagent : undefined;
              const spawn = isRecord(subagent) ? subagent.thread_spawn : undefined;
              rollout.parentThreadId = identifier(payload.parent_thread_id)
                ?? (isRecord(spawn) ? identifier(spawn.parent_thread_id) : undefined);
            } else if (record.type === "turn_context") {
              const turnId = identifier(payload.turn_id);
              const modelId = identifier(payload.model);
              if (turnId && modelId) {
                if (metadataRecords++ >= MAX_RECORDS) issue("turn_context_limit");
                else rollout.models.set(turnId, modelId);
              }
            } else if (record.type === "event_msg" && (payload.type === "task_started" || payload.type === "task_complete")) {
              const turnId = identifier(payload.turn_id);
              if (turnId) {
                if (metadataRecords++ >= MAX_RECORDS) issue("task_metadata_limit");
                else if (payload.type === "task_started") rollout.startedTurns.add(turnId);
                else rollout.completedTurns.add(turnId);
              }
            } else if (record.type === "token_usage_record") {
              if (!rollout.threadId) { issue("missing_thread_metadata"); return; }
              const threadId = identifier(payload.thread_id);
              // Foreign records copied into a fork are history, not child spend.
              if (threadId && threadId !== rollout.threadId) return;
              const turnId = identifier(payload.turn_id);
              const responseId = identifier(payload.response_id);
              const usage = payload.usage;
              if (!threadId || !turnId || !responseId || !isRecord(usage)
                || !counter(usage.input_tokens) || !counter(usage.output_tokens)
                || (usage.cached_input_tokens !== undefined && (!counter(usage.cached_input_tokens)
                  || usage.cached_input_tokens > usage.input_tokens))) {
                issue("invalid_response_usage");
                return;
              }
              if (records++ >= MAX_RECORDS) { issue("response_record_limit"); return; }
              const cacheReadTokens = usage.cached_input_tokens ?? 0;
              let reasoningTokens = 0;
              if (usage.reasoning_output_tokens !== undefined) {
                if (counter(usage.reasoning_output_tokens) && usage.reasoning_output_tokens <= usage.output_tokens) {
                  reasoningTokens = usage.reasoning_output_tokens;
                } else issue("invalid_reasoning_usage");
              }
              rollout.responses.push({ threadId, turnId, responseId,
                tokensIn: usage.input_tokens - cacheReadTokens,
                tokensOut: usage.output_tokens, cacheReadTokens, reasoningTokens });
            }
          }, issue);
          if (!rollout.threadId) issue("missing_thread_metadata");
        } catch { issue("unreadable_rollout"); }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") issue("unreadable_rollout_directory");
    }
  };
  await visit(join(home, "sessions"));
  const roots = new Set(rollouts.filter((r) => r.threadId && !r.parentThreadId).map((r) => r.threadId!));
  const mainThreadId = identifier(options.mainThreadId) ?? (roots.size === 1 ? [...roots][0] : undefined);
  const threads = new Map<string, Rollout>();
  const threadModels = new Map<string, Map<string, string>>();
  const threadStarts = new Map<string, Set<string>>();
  const threadCompletions = new Map<string, Set<string>>();
  for (const rollout of rollouts) {
    if (!rollout.threadId) continue;
    const prior = threads.get(rollout.threadId);
    if (prior && prior.parentThreadId !== rollout.parentThreadId) issue("conflicting_thread_parent");
    threads.set(rollout.threadId, rollout);
    const models = threadModels.get(rollout.threadId) ?? new Map<string, string>();
    for (const [turnId, modelId] of rollout.models) {
      if (models.has(turnId) && models.get(turnId) !== modelId) issue("conflicting_turn_model");
      else models.set(turnId, modelId);
    }
    threadModels.set(rollout.threadId, models);
    const starts = threadStarts.get(rollout.threadId) ?? new Set<string>();
    for (const turnId of rollout.startedTurns) starts.add(turnId);
    threadStarts.set(rollout.threadId, starts);
    const completions = threadCompletions.get(rollout.threadId) ?? new Set<string>();
    for (const turnId of rollout.completedTurns) completions.add(turnId);
    threadCompletions.set(rollout.threadId, completions);
  }
  const belongsToRun = (id: string): boolean => {
    const seen = new Set<string>();
    let current: string | undefined = id;
    while (current && !seen.has(current)) {
      if (current === mainThreadId) return true;
      seen.add(current);
      current = threads.get(current)?.parentThreadId;
    }
    return false;
  };
  const inheritedTurn = (rollout: Rollout, turnId: string): boolean => {
    const visited = new Set<string>();
    let parent = rollout.parentThreadId;
    while (parent && !visited.has(parent)) {
      visited.add(parent);
      if (threadModels.get(parent)?.has(turnId)) return true;
      parent = threads.get(parent)?.parentThreadId;
    }
    return false;
  };
  const responses: CodexResponseUsage[] = [];
  const seen = new Map<string, CodexResponseUsage>();
  const main = emptyUsage();
  const children = emptyUsage();
  const models = new Map<string, AdapterModelUsage>();
  let mainResponses = 0;
  for (const rollout of rollouts) {
    if (!rollout.threadId || !belongsToRun(rollout.threadId)) {
      issue("unlinked_thread");
      continue;
    }
    if (!rollout.responses.length) issue("thread_without_response_usage");
    if (rollout.threadId !== mainThreadId) {
      const ownTurns = new Set(rollout.responses.map((response) => response.turnId));
      for (const turnId of threadStarts.get(rollout.threadId) ?? []) if (!inheritedTurn(rollout, turnId)) ownTurns.add(turnId);
      for (const turnId of ownTurns) {
        if (!threadCompletions.get(rollout.threadId)?.has(turnId)) issue("unfinished_child_turn");
      }
    }
    for (const response of rollout.responses) {
      const modelId = threadModels.get(response.threadId)?.get(response.turnId)
        ?? (response.threadId === mainThreadId ? identifier(options.defaultModel) : undefined);
      if (modelId) response.modelId = modelId;
      else issue("missing_response_model");
      const key = `${response.threadId}\0${response.responseId}`;
      const prior = seen.get(key);
      if (prior) {
        if (JSON.stringify(prior) !== JSON.stringify(response)) issue("conflicting_response_usage");
        continue;
      }
      seen.set(key, response);
      responses.push(response);
      if (response.threadId === mainThreadId) { addUsage(main, response); mainResponses++; }
      else addUsage(children, response);
      if (modelId) {
        const usage = models.get(modelId) ?? { modelId, tokensIn: 0, tokensOut: 0, cacheReadTokens: 0, cacheCreationTokens: 0 };
        usage.tokensIn += response.tokensIn;
        usage.tokensOut += response.tokensOut;
        usage.cacheReadTokens += response.cacheReadTokens;
        models.set(modelId, usage);
      }
    }
  }
  return { schema: "metabench/codex-usage/v1", ...(mainThreadId ? { mainThreadId } : {}), responses,
    main, children, models: [...models.values()].sort((a, b) => a.modelId.localeCompare(b.modelId)),
    mainResponses, usageComplete: mainResponses > 0 && issues.size === 0, issues: [...issues].sort() };
}
