#!/usr/bin/env node
/**
 * Run DeepSeek Harness headlessly through OpenRouter for Metabench.
 *
 * The final event contains the assistant's completion contract. Token accounting
 * comes from all fresh plaintext session journals, including retry attempts and
 * subagents; the parent-only stdout projection is a diagnostic fallback. dsh does
 * not expose provider dollar accounting, so cost_usd is never fabricated.
 */

import { spawn } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import {
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";

const DEFAULT_MODEL = "openrouter/deepseek/deepseek-v4.1-flash";
const TOKEN_KEYS = ["tokens_in", "tokens_out", "cache_read_tokens", "cache_creation_tokens"];
const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const INT_SOURCE_RE = /^-?(?:0|[1-9]\d*)$/;

const isPlainObject = (value) =>
  typeof value === "object" && value !== null && !Array.isArray(value);

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function splitLines(text) {
  if (text.length === 0) return [];
  return text.replace(/\r?\n$/, "").split(/\r\n|\r|\n/);
}

async function removeReservedPath(envName) {
  const target = (process.env[envName] ?? "").trim();
  if (!target) return;
  try {
    const stat = await lstat(target);
    if (stat.isDirectory()) {
      await rm(target, { recursive: true, force: true });
    } else {
      await unlink(target);
    }
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }
}

async function writeUsage(body) {
  const target = (process.env.METABENCH_RUN ?? "").trim();
  if (!target) return;
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, JSON.stringify(body), "utf8");
}

function profilePatch(modelId, sessionsDir) {
  // JSON is valid YAML. Keep secrets in the environment, referenced by name.
  const modelConfig = { id: modelId, reasoningEfforts: { off: null, max: "max" } };
  if (modelId === "deepseek/deepseek-v4.1-flash") {
    // This release predates V4.1 in pi-ai's bundled catalog. The context
    // capacity is from OpenRouter's public models API. Keep dsh's existing
    // output default: an explicit maxTokens also reserves that full amount
    // from the context before compaction and caps every model request.
    modelConfig.contextWindow = 1048576;
  }
  return [
    {
      id: "agent-default-model",
      config: { provider: "openrouter", model: modelId, reasoningEffort: "max" },
    },
    {
      id: "llm-pi-ai",
      config: {
        providers: {
          openrouter: {
            apiKeyEnv: "OPENROUTER_API_KEY",
            api: "openai-completions",
            baseURL: "https://openrouter.ai/api/v1",
            reasoning: "max",
            models: [modelConfig],
          },
        },
      },
    },
    {
      id: "session-persistence-jsonl",
      config: { root: sessionsDir, compression: "none" },
    },
    // The title helper makes an auxiliary LLM call but drops its usage.
    // A one-shot benchmark needs no generated sidebar title.
    { id: "session-title-llm", disabled: true },
  ];
}

function runDsh(prompt, env) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn("dsh", ["--profile", "headless", "--json"], { env });
    const stdoutChunks = [];
    const stderrChunks = [];
    child.stdout.on("data", (chunk) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk) => stderrChunks.push(chunk));
    child.on("error", rejectRun);
    child.stdin.on("error", () => {});
    child.on("close", (code) => {
      resolveRun({
        code: code ?? 1,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
      });
    });
    child.stdin.end(prompt, "utf8");
  });
}

function parseEvents(stdout) {
  const events = [];
  let valid = true;
  for (const line of splitLines(stdout)) {
    if (!line.trim()) continue;
    try {
      const event = JSON.parse(line);
      if (!isPlainObject(event)) throw new Error("event is not an object");
      events.push(event);
    } catch {
      valid = false;
    }
  }
  return { events, valid };
}

function parseJournalLine(line) {
  const nonIntKeys = new WeakMap();
  const parsed = JSON.parse(line, function reviver(key, value, context) {
    if (
      typeof value === "number" &&
      typeof context?.source === "string" &&
      !INT_SOURCE_RE.test(context.source) &&
      this &&
      typeof this === "object"
    ) {
      let keys = nonIntKeys.get(this);
      if (!keys) {
        keys = new Set();
        nonIntKeys.set(this, keys);
      }
      keys.add(key);
    }
    return value;
  });
  return { parsed, nonIntKeys };
}

function isStrictInt(holder, key, nonIntKeys) {
  const value = holder[key];
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    !nonIntKeys.get(holder)?.has(key)
  );
}

async function collectJsonlFiles(dir) {
  const results = [];
  async function walk(current) {
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch (err) {
      if (err?.code === "ENOENT") return;
      throw err;
    }
    for (const entry of entries) {
      const full = join(current, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        results.push(full);
      }
    }
  }
  await walk(dir);
  return results.sort();
}

async function journalUsage(sessionsDir) {
  let files;
  try {
    files = await collectJsonlFiles(sessionsDir);
  } catch {
    return null;
  }
  if (files.length === 0) return null;

  const body = emptyUsage(true);
  const models = new Map();
  const seen = new Set();
  const childIds = new Set();
  let attempts = 0;

  try {
    for (const filePath of files) {
      const text = await readFile(filePath, "utf8");
      const lines = splitLines(text);
      if (lines.length === 0) throw new Error("missing session header");

      const parsedRows = lines.map(parseJournalLine);
      const { parsed: header, nonIntKeys: headerNonInts } = parsedRows[0];
      if (!isPlainObject(header)) throw new Error("missing session header");

      const identity = header.id;
      if (
        header.type !== "session" ||
        !isStrictInt(header, "version", headerNonInts) ||
        header.version !== 4 ||
        typeof header.isSeeded !== "boolean" ||
        typeof identity !== "string" ||
        !identity ||
        seen.has(identity)
      ) {
        throw new Error("unsupported or duplicated session header");
      }
      seen.add(identity);

      const events = [];
      for (let index = 0; index < parsedRows.length - 1; index++) {
        const { parsed: event, nonIntKeys } = parsedRows[index + 1];
        if (
          !isPlainObject(event) ||
          !isStrictInt(event, "seq", nonIntKeys) ||
          event.seq !== index ||
          !isPlainObject(event.data)
        ) {
          throw new Error("invalid session event sequence");
        }
        events.push(event);
      }

      let cut = 0;
      if (header.isSeeded === true) {
        const markers = [];
        for (let index = 0; index < events.length; index++) {
          if (events[index].type === "session/end-seed" && events[index].data.inherited === true) {
            markers.push(index);
          }
        }
        if (markers.length === 0) throw new Error("seeded session has no inherited boundary");
        cut = markers[markers.length - 1] + 1;
      }

      let currentModel = null;
      const openSteps = new Set();
      const openTurns = new Set();
      const pendingCompactions = new Set();
      let sawTurnEnd = false;
      let sawRequest = false;
      let sessionAttempts = 0;

      for (let index = 0; index < events.length; index++) {
        const event = events[index];
        const data = event.data;
        const kind = event.type;

        if (kind === "request/header") {
          const headerObj = isPlainObject(data.header) ? data.header : {};
          const configObj = isPlainObject(headerObj.config) ? headerObj.config : {};
          currentModel = modelName(configObj);
        } else if (kind === "request/context") {
          currentModel = modelName(data);
        }

        if (index < cut) continue;

        if (kind === "request/header" || kind === "request/context") {
          sawRequest = true;
        }
        if (kind === "turn/start") {
          openTurns.add(data.turn ?? null);
        } else if (kind === "step/start") {
          openSteps.add(JSON.stringify([data.turn ?? null, data.step ?? null]));
          openTurns.add(data.turn ?? null);
        } else if (kind === "step/end") {
          openSteps.delete(JSON.stringify([data.turn ?? null, data.step ?? null]));
        } else if (kind === "turn/end") {
          sawTurnEnd = true;
          openTurns.delete(data.turn ?? null);
        } else if (kind === "subagent/catalog") {
          childIds.add(data.childId ?? null);
        } else if (kind === "compaction/start") {
          pendingCompactions.add(data.compactionId ?? null);
        } else if (kind === "compaction/end") {
          if (data.error !== undefined && data.error !== null) {
            body.usage_complete = false;
          }
        }

        if (
          kind === "assistant/message" ||
          kind === "assistant/attempt" ||
          kind === "compaction/summary"
        ) {
          if (kind === "compaction/summary") {
            pendingCompactions.delete(data.compactionId ?? null);
            if (data.llmStreamCall !== true) continue;
          }
          attempts += 1;
          sessionAttempts += 1;
          if (kind !== "compaction/summary") {
            openTurns.add(data.turn ?? null);
          }
          let sample = kind !== "assistant/attempt" ? data.usage : undefined;
          if (sample === undefined || sample === null) {
            sample = attemptUsage(data.stream);
          }
          let identityModel = currentModel;
          if (kind === "assistant/message") {
            const msg = isPlainObject(data.message) ? data.message : {};
            const src = isPlainObject(msg.source) ? msg.source : {};
            identityModel = modelName(src) ?? currentModel;
          } else if (kind === "compaction/summary") {
            identityModel = modelName(data);
          }
          if (sample === undefined || sample === null || identityModel === null) {
            body.usage_complete = false;
            continue;
          }
          const { counts, complete } = canonicalUsage(sample);
          if (!complete) body.usage_complete = false;
          let target = models.get(identityModel);
          if (!target) {
            target = { model: identityModel, ...emptyCounts() };
            models.set(identityModel, target);
          }
          addCounts(body, counts);
          addCounts(target, counts);
        }
      }

      if (
        openSteps.size > 0 ||
        openTurns.size > 0 ||
        pendingCompactions.size > 0 ||
        (sessionAttempts > 0 && !sawTurnEnd) ||
        (sawRequest && sessionAttempts === 0)
      ) {
        body.usage_complete = false;
      }
    }

    if (attempts === 0 || ![...childIds].every((id) => seen.has(id))) {
      body.usage_complete = false;
    }
    if (models.size > 0) {
      body.models = [...models.values()];
    }
    return body;
  } catch {
    return null;
  }
}

function attemptUsage(stream) {
  if (!Array.isArray(stream)) return null;
  for (let i = stream.length - 1; i >= 0; i--) {
    const record = stream[i];
    if (isPlainObject(record) && record.type === "chunk" && isPlainObject(record.chunk)) {
      if (record.chunk.type === "usage") {
        return record.chunk.usage ?? null;
      }
    }
  }
  return null;
}

function modelName(route) {
  if (!isPlainObject(route)) return null;
  const { provider, model } = route;
  if (typeof provider !== "string" || !provider || typeof model !== "string" || !model) {
    return null;
  }
  return `${provider}/${model}`;
}

function streamUsage(events, model) {
  const body = emptyUsage(false);
  for (const event of events) {
    if (event.type === "status" && event.phase === "step_end") {
      try {
        const { counts } = canonicalUsage(event.usage);
        addCounts(body, counts);
      } catch {
        continue;
      }
    }
  }
  if (TOKEN_KEYS.some((key) => body[key] > 0)) {
    body.models = [
      {
        model,
        tokens_in: body.tokens_in,
        tokens_out: body.tokens_out,
        cache_read_tokens: body.cache_read_tokens,
        cache_creation_tokens: body.cache_creation_tokens,
      },
    ];
  }
  return body;
}

function canonicalUsage(sample) {
  if (!isPlainObject(sample)) throw new TypeError("usage is not an object");
  const counts = emptyCounts();
  let complete = true;
  for (const [source, target, optional] of [
    ["inputTokens", "tokens_in", false],
    ["outputTokens", "tokens_out", false],
    ["cacheReadTokens", "cache_read_tokens", true],
    ["cacheWriteTokens", "cache_creation_tokens", true],
  ]) {
    try {
      const raw = Object.hasOwn(sample, source) ? sample[source] : optional ? 0 : undefined;
      counts[target] = nonnegative(raw);
    } catch {
      complete = false;
    }
  }
  return { counts, complete };
}

function nonnegative(value) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new RangeError("usage field is not a finite nonnegative number");
  }
  return value;
}

function emptyCounts() {
  return {
    tokens_in: 0,
    tokens_out: 0,
    cache_read_tokens: 0,
    cache_creation_tokens: 0,
  };
}

function emptyUsage(complete) {
  return { ...emptyCounts(), usage_complete: complete };
}

function addCounts(target, counts) {
  for (const key of TOKEN_KEYS) {
    target[key] += counts[key];
    nonnegative(target[key]);
  }
}

async function copyRegularNoFollow(src, dst) {
  const noFollow = typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0;
  const handle = await open(src, fsConstants.O_RDONLY | noFollow);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return;
    const data = await handle.readFile();
    await mkdir(dirname(dst), { recursive: true });
    await writeFile(dst, data);
  } finally {
    await handle.close();
  }
}

async function writeSessions(stdout, sessionsDir) {
  const rawDest = (process.env.METABENCH_SESSIONS_DIR ?? "").trim();
  if (!rawDest) return;
  try {
    if (stdout) {
      await mkdir(rawDest, { recursive: true });
      await writeFile(join(rawDest, "stream.ndjson"), stdout, "utf8");
    }
    const rootStat = await lstat(sessionsDir).catch(() => null);
    if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) return;

    async function walk(current) {
      const entries = (await readdir(current, { withFileTypes: true })).sort((a, b) =>
        a.name.localeCompare(b.name),
      );
      const relDir = relative(sessionsDir, current);
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        const srcPath = join(current, entry.name);
        if (entry.isDirectory()) {
          await walk(srcPath);
        } else if (entry.isFile()) {
          const dstPath = relDir
            ? join(rawDest, "journals", relDir, entry.name)
            : join(rawDest, "journals", entry.name);
          await copyRegularNoFollow(srcPath, dstPath);
        }
      }
    }
    await walk(sessionsDir);
  } catch {
    // Diagnostic session staging is best-effort and must not mask run completion.
  }
}

async function main() {
  await removeReservedPath("METABENCH_RUN");
  await removeReservedPath("METABENCH_SESSIONS_DIR");

  const prompt = await readStdin();
  if (!prompt.trim()) {
    process.stderr.write("metabench-deepseek: empty prompt\n");
    return 1;
  }
  if (!(process.env.OPENROUTER_API_KEY ?? "").trim()) {
    process.stderr.write("metabench-deepseek: OPENROUTER_API_KEY is not set\n");
    return 1;
  }

  const model = (process.env.METABENCH_HARNESS_MODEL ?? "").trim() || DEFAULT_MODEL;
  const modelId = model.startsWith("openrouter/") ? model.slice("openrouter/".length) : model;
  if (!MODEL_ID_RE.test(modelId)) {
    process.stderr.write("metabench-deepseek: model must be an OpenRouter vendor/model id\n");
    return 1;
  }

  const home = await mkdtemp(join(tmpdir(), "metabench-deepseek-"));
  try {
    const sessions = join(home, "sessions");
    const patch = profilePatch(modelId, sessions);
    await writeFile(join(home, "cordis.patch.yml"), JSON.stringify(patch), "utf8");
    const env = {
      ...process.env,
      DSH_HOME: home,
      DSH_PERMISSION_MODE: "danger-full-access",
      DSH_TELEMETRY_DISABLED: "1",
    };

    let proc;
    try {
      proc = await runDsh(prompt, env);
    } catch (error) {
      await removeReservedPath("METABENCH_RUN");
      await removeReservedPath("METABENCH_SESSIONS_DIR");
      await writeUsage(emptyUsage(false));
      process.stderr.write(`metabench-deepseek: could not launch dsh: ${error.message ?? error}\n`);
      return 1;
    }

    if (proc.stderr) {
      process.stderr.write(proc.stderr);
    }
    await removeReservedPath("METABENCH_RUN");
    await removeReservedPath("METABENCH_SESSIONS_DIR");

    const { events, valid: streamValid } = parseEvents(proc.stdout);
    let finalEvent = null;
    for (let i = events.length - 1; i >= 0; i--) {
      const ev = events[i];
      if (ev.type === "final" && typeof ev.text === "string" && ev.text.trim()) {
        finalEvent = ev;
        break;
      }
    }

    if (finalEvent !== null) {
      const answer = finalEvent.text;
      process.stdout.write(answer.endsWith("\n") ? answer : `${answer}\n`);
    } else {
      process.stderr.write("metabench-deepseek: dsh emitted no final answer\n");
    }

    let usage = await journalUsage(sessions);
    if (usage === null) {
      usage = streamUsage(events, `openrouter/${modelId}`);
    }
    if (proc.code !== 0 || !streamValid || finalEvent === null) {
      usage.usage_complete = false;
    }
    await writeUsage(usage);
    await writeSessions(proc.stdout, sessions);
    return proc.code !== 0 ? proc.code : finalEvent !== null ? 0 : 1;
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

process.exitCode = await main();
