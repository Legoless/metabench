import assert from "node:assert/strict";
import { test } from "node:test";
import { appendFile, chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  aggregateMusecodeSessionUsage,
  hasMusecodeExplicitAuth,
  musecodeArgs,
  MusecodeAdapter,
  musecodeRunEnvironment,
  parseMusecodeJsonLines,
  parseMusecodeStream,
  musecodeAuthHasInlineCredential,
  readMusecodeSessionUsage,
} from "../adapters/musecode.js";
import { SecretRegistry } from "../adapters/secrets.js";

// Fixtures are verbatim lines from a Muse Code 1.4.6-R6000.1 run (`muse exec --json
// --yolo --effort high`, session 01a1317a-…-000000000003) against a fake Meta
// provider; long request-snapshot records are dropped.
// Main session.jsonl: model config, two model calls, three goal_usage_attribution records (one per model call plus a tool step) and the terminal.
const MAIN_SESSION_LINES = [
  "{\"schema_version\":1,\"id\":\"ad6033e2-e35b-40a6-a235-0f514f316d38\",\"stream\":{\"kind\":\"session\",\"id\":\"01a1317a-0000-7000-8000-000000000003\"},\"sequence\":11,\"recorded_at\":1791831831523331,\"record_type\":\"event\",\"durability\":\"durable\",\"causation_id\":\"c1c3f3c7-f313-497a-a73e-33ee6499e9b5\",\"payload_type\":\"run.model.configured\",\"payload_schema_version\":1,\"payload\":{\"kind\":\"run_model\",\"record\":{\"command_id\":\"c1c3f3c7-f313-497a-a73e-33ee6499e9b5\",\"display_label\":\"muse-wonder-1.0\",\"model_id\":\"muse-wonder-1.0\",\"profile_id\":null,\"provider_id\":\"meta\",\"run_stream\":{\"id\":\"c1c3f3c7-f313-497a-a73e-33ee6499e9b5\",\"kind\":\"run\"},\"source\":\"startup\"}}}",
  "{\"schema_version\":1,\"id\":\"5db2d4b9-6eec-41f9-820f-231ef00b167d\",\"stream\":{\"kind\":\"session\",\"id\":\"01a1317a-0000-7000-8000-000000000003\"},\"sequence\":45,\"recorded_at\":1791831831827152,\"record_type\":\"event\",\"durability\":\"durable\",\"causation_id\":null,\"payload_type\":\"runtime.session\",\"payload_schema_version\":1,\"payload\":{\"event\":{\"kind\":\"goal_usage_attribution\",\"record\":{\"goal_attribution\":{\"mode\":\"none\"},\"owner\":{\"owner_id\":\"main-root\",\"owner_type\":\"main_root\",\"requester_kind\":\"main\",\"run_id\":\"c1c3f3c7-f313-497a-a73e-33ee6499e9b5\",\"session_id\":\"01a1317a-0000-7000-8000-000000000003\"},\"quantity\":{\"cached_tokens\":0,\"input_tokens\":20000,\"main_llm_steps\":1,\"output_tokens\":500,\"reasoning_tokens\":200,\"reported\":true,\"unit\":\"tokens\"},\"schema_version\":1,\"usage_family\":\"provider\",\"usage_id\":\"usage-cfd314ae-e387-4e13-ad9e-29d7d13376bb\"}},\"kind\":\"run\",\"run_id\":\"c1c3f3c7-f313-497a-a73e-33ee6499e9b5\",\"source_run_record_id\":\"cfd314ae-e387-4e13-ad9e-29d7d13376bb\",\"source_run_record_sequence\":19}}",
  "{\"schema_version\":1,\"id\":\"e9d44150-db8b-4b7f-b2b0-2f977d79526e\",\"stream\":{\"kind\":\"session\",\"id\":\"01a1317a-0000-7000-8000-000000000003\"},\"sequence\":46,\"recorded_at\":1791831831831350,\"record_type\":\"event\",\"durability\":\"durable\",\"causation_id\":null,\"payload_type\":\"runtime.session\",\"payload_schema_version\":1,\"payload\":{\"event\":{\"duration_ms\":42,\"finish_reason\":\"tool_calls\",\"kind\":\"model_completed\",\"model\":\"muse-wonder-1.0\",\"usage\":{\"cache_read_tokens\":0,\"cache_write_tokens\":0,\"cached_tokens\":0,\"input_tokens\":20000,\"output_tokens\":500,\"reasoning_tokens\":200}},\"kind\":\"run\",\"run_id\":\"c1c3f3c7-f313-497a-a73e-33ee6499e9b5\",\"source_run_record_id\":\"8f970d09-b9f5-44a9-a5ba-dda49a8ec706\",\"source_run_record_sequence\":20}}",
  "{\"schema_version\":1,\"id\":\"a8295126-27b6-49d7-a300-7045dfe4afd1\",\"stream\":{\"kind\":\"session\",\"id\":\"01a1317a-0000-7000-8000-000000000003\"},\"sequence\":60,\"recorded_at\":1791831831905087,\"record_type\":\"event\",\"durability\":\"durable\",\"causation_id\":null,\"payload_type\":\"runtime.session\",\"payload_schema_version\":1,\"payload\":{\"event\":{\"kind\":\"goal_usage_attribution\",\"record\":{\"goal_attribution\":{\"mode\":\"none\"},\"owner\":{\"owner_id\":\"main-root\",\"owner_type\":\"main_root\",\"requester_kind\":\"main\",\"run_id\":\"c1c3f3c7-f313-497a-a73e-33ee6499e9b5\",\"session_id\":\"01a1317a-0000-7000-8000-000000000003\"},\"quantity\":{\"cached_tokens\":0,\"input_tokens\":0,\"main_llm_steps\":0,\"output_tokens\":0,\"reasoning_tokens\":0,\"reported\":false,\"unit\":\"tokens\"},\"schema_version\":1,\"usage_family\":\"tool\",\"usage_id\":\"usage-1e4563bc-c126-4d4b-b3f4-4f15ba1717ce\"}},\"kind\":\"run\",\"run_id\":\"c1c3f3c7-f313-497a-a73e-33ee6499e9b5\",\"source_run_record_id\":\"1e4563bc-c126-4d4b-b3f4-4f15ba1717ce\",\"source_run_record_sequence\":23}}",
  "{\"schema_version\":1,\"id\":\"52a027dd-0c2b-44fe-bf12-274ef33da21a\",\"stream\":{\"kind\":\"session\",\"id\":\"01a1317a-0000-7000-8000-000000000003\"},\"sequence\":77,\"recorded_at\":1791831831948575,\"record_type\":\"event\",\"durability\":\"durable\",\"causation_id\":null,\"payload_type\":\"runtime.session\",\"payload_schema_version\":1,\"payload\":{\"event\":{\"kind\":\"goal_usage_attribution\",\"record\":{\"goal_attribution\":{\"mode\":\"none\"},\"owner\":{\"owner_id\":\"main-root\",\"owner_type\":\"main_root\",\"requester_kind\":\"main\",\"run_id\":\"c1c3f3c7-f313-497a-a73e-33ee6499e9b5\",\"session_id\":\"01a1317a-0000-7000-8000-000000000003\"},\"quantity\":{\"cached_tokens\":19968,\"input_tokens\":21000,\"main_llm_steps\":1,\"output_tokens\":40,\"reasoning_tokens\":10,\"reported\":true,\"unit\":\"tokens\"},\"schema_version\":1,\"usage_family\":\"provider\",\"usage_id\":\"usage-d729990c-e1ca-4a74-a827-137affd5687f\"}},\"kind\":\"run\",\"run_id\":\"c1c3f3c7-f313-497a-a73e-33ee6499e9b5\",\"source_run_record_id\":\"d729990c-e1ca-4a74-a827-137affd5687f\",\"source_run_record_sequence\":31}}",
  "{\"schema_version\":1,\"id\":\"ba7f307a-4bb5-4c3a-b7e5-a6710c17c26e\",\"stream\":{\"kind\":\"session\",\"id\":\"01a1317a-0000-7000-8000-000000000003\"},\"sequence\":78,\"recorded_at\":1791831831952327,\"record_type\":\"event\",\"durability\":\"durable\",\"causation_id\":null,\"payload_type\":\"runtime.session\",\"payload_schema_version\":1,\"payload\":{\"event\":{\"duration_ms\":15,\"kind\":\"model_completed\",\"model\":\"muse-wonder-1.0\",\"usage\":{\"cache_read_tokens\":19968,\"cache_write_tokens\":0,\"cached_tokens\":19968,\"input_tokens\":21000,\"output_tokens\":40,\"reasoning_tokens\":10}},\"kind\":\"run\",\"run_id\":\"c1c3f3c7-f313-497a-a73e-33ee6499e9b5\",\"source_run_record_id\":\"4266d6d9-fdf4-4614-af52-eac19f5709a1\",\"source_run_record_sequence\":32}}",
  "{\"schema_version\":1,\"id\":\"2f07ba18-0fe3-4645-93ca-2a9b5179558d\",\"stream\":{\"kind\":\"session\",\"id\":\"01a1317a-0000-7000-8000-000000000003\"},\"sequence\":98,\"recorded_at\":1791831863446222,\"record_type\":\"event\",\"durability\":\"durable\",\"causation_id\":null,\"payload_type\":\"runtime.session\",\"payload_schema_version\":1,\"payload\":{\"event\":{\"eot_gate_ms\":31483,\"kind\":\"terminal\",\"reason\":null,\"terminal\":\"completed\",\"turn_duration_ms\":31911},\"kind\":\"run\",\"run_id\":\"c1c3f3c7-f313-497a-a73e-33ee6499e9b5\",\"source_run_record_id\":\"361919cd-8831-4cc0-b1b8-083e190eeb34\",\"source_run_record_sequence\":38}}",
];

// subagent/1586d93f-83f7-4495-89bb-6063ea8c56de/session.jsonl (a reminder agent): its four model_completed records.
const REMINDER_A_LINES = [
  "{\"schema_version\":1,\"id\":\"c140b823-d72b-4a71-afef-d66f08254e72\",\"stream\":{\"kind\":\"session\",\"id\":\"1586d93f-83f7-4495-89bb-6063ea8c56de\"},\"sequence\":21,\"recorded_at\":1791831832159003,\"record_type\":\"event\",\"durability\":\"durable\",\"causation_id\":null,\"payload_type\":\"runtime.session\",\"payload_schema_version\":1,\"payload\":{\"event\":{\"duration_ms\":33,\"kind\":\"model_completed\",\"model\":\"muse-wonder-1.0\",\"usage\":{\"cache_read_tokens\":8000,\"cache_write_tokens\":0,\"cached_tokens\":8000,\"input_tokens\":12000,\"output_tokens\":300,\"reasoning_tokens\":120}},\"kind\":\"run\",\"run_id\":\"1586d93f-83f7-4495-89bb-6063ea8c56de\",\"source_run_record_id\":\"37390c07-0cf0-44f4-9642-bf24220667b9\",\"source_run_record_sequence\":10}}",
  "{\"schema_version\":1,\"id\":\"1f5a7a82-37c5-4f18-bdd0-bc3e3fa4ab37\",\"stream\":{\"kind\":\"session\",\"id\":\"1586d93f-83f7-4495-89bb-6063ea8c56de\"},\"sequence\":38,\"recorded_at\":1791831832227995,\"record_type\":\"event\",\"durability\":\"durable\",\"causation_id\":null,\"payload_type\":\"runtime.session\",\"payload_schema_version\":1,\"payload\":{\"event\":{\"duration_ms\":51,\"kind\":\"model_completed\",\"model\":\"muse-wonder-1.0\",\"usage\":{\"cache_read_tokens\":8000,\"cache_write_tokens\":0,\"cached_tokens\":8000,\"input_tokens\":12000,\"output_tokens\":300,\"reasoning_tokens\":120}},\"kind\":\"run\",\"run_id\":\"1586d93f-83f7-4495-89bb-6063ea8c56de\",\"source_run_record_id\":\"e6c40f0f-5a8b-40b8-86c8-b5cc0e59431d\",\"source_run_record_sequence\":20}}",
  "{\"schema_version\":1,\"id\":\"aa5517c5-5596-4843-9338-8ea9df96f96b\",\"stream\":{\"kind\":\"session\",\"id\":\"1586d93f-83f7-4495-89bb-6063ea8c56de\"},\"sequence\":54,\"recorded_at\":1791831832295247,\"record_type\":\"event\",\"durability\":\"durable\",\"causation_id\":null,\"payload_type\":\"runtime.session\",\"payload_schema_version\":1,\"payload\":{\"event\":{\"duration_ms\":51,\"kind\":\"model_completed\",\"model\":\"muse-wonder-1.0\",\"usage\":{\"cache_read_tokens\":8000,\"cache_write_tokens\":0,\"cached_tokens\":8000,\"input_tokens\":12000,\"output_tokens\":300,\"reasoning_tokens\":120}},\"kind\":\"run\",\"run_id\":\"1586d93f-83f7-4495-89bb-6063ea8c56de\",\"source_run_record_id\":\"6379f180-4567-4271-8669-5e7395b11e4a\",\"source_run_record_sequence\":29}}",
  "{\"schema_version\":1,\"id\":\"937f390f-6c0b-4685-918f-6f248a13867e\",\"stream\":{\"kind\":\"session\",\"id\":\"1586d93f-83f7-4495-89bb-6063ea8c56de\"},\"sequence\":70,\"recorded_at\":1791831832356246,\"record_type\":\"event\",\"durability\":\"durable\",\"causation_id\":null,\"payload_type\":\"runtime.session\",\"payload_schema_version\":1,\"payload\":{\"event\":{\"duration_ms\":46,\"kind\":\"model_completed\",\"model\":\"muse-wonder-1.0\",\"usage\":{\"cache_read_tokens\":8000,\"cache_write_tokens\":0,\"cached_tokens\":8000,\"input_tokens\":12000,\"output_tokens\":300,\"reasoning_tokens\":120}},\"kind\":\"run\",\"run_id\":\"1586d93f-83f7-4495-89bb-6063ea8c56de\",\"source_run_record_id\":\"b6c42e4f-4202-4fb5-8ad7-77664d862c53\",\"source_run_record_sequence\":38}}",
];

// subagent/953220dc-1ee6-4367-b54f-d1e193b3cb5b/session.jsonl (a reminder agent): its four model_completed records.
const REMINDER_B_LINES = [
  "{\"schema_version\":1,\"id\":\"05f543a9-bd96-4eff-99da-0c5b70c0988c\",\"stream\":{\"kind\":\"session\",\"id\":\"953220dc-1ee6-4367-b54f-d1e193b3cb5b\"},\"sequence\":30,\"recorded_at\":1791831863201352,\"record_type\":\"event\",\"durability\":\"durable\",\"causation_id\":null,\"payload_type\":\"runtime.session\",\"payload_schema_version\":1,\"payload\":{\"event\":{\"duration_ms\":8,\"kind\":\"model_completed\",\"model\":\"muse-wonder-1.0\",\"usage\":{\"cache_read_tokens\":8000,\"cache_write_tokens\":0,\"cached_tokens\":8000,\"input_tokens\":12000,\"output_tokens\":300,\"reasoning_tokens\":120}},\"kind\":\"run\",\"run_id\":\"953220dc-1ee6-4367-b54f-d1e193b3cb5b\",\"source_run_record_id\":\"60156c00-dfc3-4573-bb21-2326a744d1b7\",\"source_run_record_sequence\":11}}",
  "{\"schema_version\":1,\"id\":\"ade7015c-fc9c-4625-8a4a-a7e0d5692718\",\"stream\":{\"kind\":\"session\",\"id\":\"953220dc-1ee6-4367-b54f-d1e193b3cb5b\"},\"sequence\":47,\"recorded_at\":1791831863270164,\"record_type\":\"event\",\"durability\":\"durable\",\"causation_id\":null,\"payload_type\":\"runtime.session\",\"payload_schema_version\":1,\"payload\":{\"event\":{\"duration_ms\":48,\"kind\":\"model_completed\",\"model\":\"muse-wonder-1.0\",\"usage\":{\"cache_read_tokens\":8000,\"cache_write_tokens\":0,\"cached_tokens\":8000,\"input_tokens\":12000,\"output_tokens\":300,\"reasoning_tokens\":120}},\"kind\":\"run\",\"run_id\":\"953220dc-1ee6-4367-b54f-d1e193b3cb5b\",\"source_run_record_id\":\"703e2e89-2f12-420c-9ba8-c47c02e0e9ae\",\"source_run_record_sequence\":21}}",
  "{\"schema_version\":1,\"id\":\"69c0f32d-3c28-4c87-9a08-2d1b628f4048\",\"stream\":{\"kind\":\"session\",\"id\":\"953220dc-1ee6-4367-b54f-d1e193b3cb5b\"},\"sequence\":63,\"recorded_at\":1791831863348292,\"record_type\":\"event\",\"durability\":\"durable\",\"causation_id\":null,\"payload_type\":\"runtime.session\",\"payload_schema_version\":1,\"payload\":{\"event\":{\"duration_ms\":49,\"kind\":\"model_completed\",\"model\":\"muse-wonder-1.0\",\"usage\":{\"cache_read_tokens\":8000,\"cache_write_tokens\":0,\"cached_tokens\":8000,\"input_tokens\":12000,\"output_tokens\":300,\"reasoning_tokens\":120}},\"kind\":\"run\",\"run_id\":\"953220dc-1ee6-4367-b54f-d1e193b3cb5b\",\"source_run_record_id\":\"2dd2b6a1-2a87-4a5a-8837-fa0689c4d86a\",\"source_run_record_sequence\":30}}",
  "{\"schema_version\":1,\"id\":\"ed9ff901-59d7-4c49-a8bc-dd91f285b9e7\",\"stream\":{\"kind\":\"session\",\"id\":\"953220dc-1ee6-4367-b54f-d1e193b3cb5b\"},\"sequence\":79,\"recorded_at\":1791831863413147,\"record_type\":\"event\",\"durability\":\"durable\",\"causation_id\":null,\"payload_type\":\"runtime.session\",\"payload_schema_version\":1,\"payload\":{\"event\":{\"duration_ms\":50,\"kind\":\"model_completed\",\"model\":\"muse-wonder-1.0\",\"usage\":{\"cache_read_tokens\":8000,\"cache_write_tokens\":0,\"cached_tokens\":8000,\"input_tokens\":12000,\"output_tokens\":300,\"reasoning_tokens\":120}},\"kind\":\"run\",\"run_id\":\"953220dc-1ee6-4367-b54f-d1e193b3cb5b\",\"source_run_record_id\":\"d1c503c0-92b2-4d3c-9d0d-ae82b90a6191\",\"source_run_record_sequence\":39}}",
];

// `muse exec --json` stdout: command accepted, model configured, one delta, completed terminal.
const STDOUT_COMPLETED_LINES = [
  "{\"schema_version\":1,\"id\":\"018f0000-0000-7000-8000-00000000c350\",\"stream\":{\"kind\":\"session\",\"id\":\"01a1317a-0000-7000-8000-000000000003\"},\"sequence\":1,\"recorded_at\":1780531400000000,\"record_type\":\"reconciliation\",\"durability\":\"durable\",\"causation_id\":\"c1c3f3c7-f313-497a-a73e-33ee6499e9b5\",\"payload_type\":\"runtime.command.accepted\",\"payload_schema_version\":1,\"payload\":{\"client_id\":null,\"command_id\":\"c1c3f3c7-f313-497a-a73e-33ee6499e9b5\",\"command_kind\":\"turn.submit\",\"kind\":\"command_accepted\"}}",
  "{\"schema_version\":1,\"id\":\"018f0000-0000-7000-8000-00000000c352\",\"stream\":{\"kind\":\"session\",\"id\":\"01a1317a-0000-7000-8000-000000000003\"},\"sequence\":3,\"recorded_at\":1780531400000002,\"record_type\":\"event\",\"durability\":\"durable\",\"causation_id\":\"c1c3f3c7-f313-497a-a73e-33ee6499e9b5\",\"payload_type\":\"run.model.configured\",\"payload_schema_version\":1,\"payload\":{\"command_id\":\"c1c3f3c7-f313-497a-a73e-33ee6499e9b5\",\"display_label\":\"muse-wonder-1.0\",\"kind\":\"run_model_configured\",\"model_id\":\"muse-wonder-1.0\",\"profile_id\":null,\"provider_id\":\"meta\",\"run_stream\":{\"id\":\"c1c3f3c7-f313-497a-a73e-33ee6499e9b5\",\"kind\":\"run\"},\"source\":\"startup\"}}",
  "{\"schema_version\":1,\"id\":\"018f0000-0000-7000-8000-00000000c39e\",\"stream\":{\"kind\":\"session\",\"id\":\"01a1317a-0000-7000-8000-000000000003\"},\"sequence\":41,\"recorded_at\":1780531400000078,\"record_type\":\"status\",\"durability\":\"ephemeral\",\"causation_id\":\"c1c3f3c7-f313-497a-a73e-33ee6499e9b5\",\"payload_type\":\"run.output.delta\",\"payload_schema_version\":1,\"payload\":{\"command_id\":\"c1c3f3c7-f313-497a-a73e-33ee6499e9b5\",\"kind\":\"run_output_delta\",\"run_stream\":{\"id\":\"c1c3f3c7-f313-497a-a73e-33ee6499e9b5\",\"kind\":\"run\"},\"text\":\"Wrote out.txt.\"}}",
  "{\"schema_version\":1,\"id\":\"018f0000-0000-7000-8000-00000000c3c2\",\"stream\":{\"kind\":\"session\",\"id\":\"01a1317a-0000-7000-8000-000000000003\"},\"sequence\":59,\"recorded_at\":1780531400000114,\"record_type\":\"event\",\"durability\":\"durable\",\"causation_id\":\"c1c3f3c7-f313-497a-a73e-33ee6499e9b5\",\"payload_type\":\"run.terminal.completed\",\"payload_schema_version\":1,\"payload\":{\"command_id\":\"c1c3f3c7-f313-497a-a73e-33ee6499e9b5\",\"kind\":\"run_terminal\",\"reason\":null,\"run_stream\":{\"id\":\"c1c3f3c7-f313-497a-a73e-33ee6499e9b5\",\"kind\":\"run\"},\"terminal\":\"completed\",\"text\":\"Wrote out.txt.\"}}",
];


// The stdout terminal when the provider rejects the key (exit code 1).
const STDOUT_FAILED_LINES = [
  STDOUT_COMPLETED_LINES[1]!,
  JSON.stringify({
    schema_version: 1,
    id: "018f0000-0000-7000-8000-00000000c3c3",
    stream: { kind: "session", id: "01a1317a-0000-7000-8000-000000000003" },
    sequence: 9,
    recorded_at: 1780531400000114,
    record_type: "event",
    durability: "durable",
    causation_id: "c1c3f3c7-f313-497a-a73e-33ee6499e9b5",
    payload_type: "run.terminal.failed",
    payload_schema_version: 1,
    payload: {
      command_id: "c1c3f3c7-f313-497a-a73e-33ee6499e9b5",
      kind: "run_terminal",
      reason: "your API key from META_API_KEY was rejected — update or unset it",
      run_stream: { id: "c1c3f3c7-f313-497a-a73e-33ee6499e9b5", kind: "run" },
      terminal: "failed",
      text: "",
    },
  }),
];

const SESSION_ID = "01a1317a-0000-7000-8000-000000000003";
// Main: (20000-0)+(21000-19968) uncached in, 19968 cached, 540 out. Each reminder
// agent: four calls of 12000 in / 8000 cached / 300 out.
const EXPECTED_TOTALS = {
  tokensIn: 21_032 + 2 * 4 * 4_000,
  tokensOut: 540 + 2 * 4 * 300,
  cacheReadTokens: 19_968 + 2 * 4 * 8_000,
  cacheCreationTokens: 0,
};

function records(lines: readonly string[]): Record<string, unknown>[] {
  return parseMusecodeJsonLines(lines.join("\n"));
}

function withModelCompletedUsage(line: string, usage: Record<string, unknown>, id?: string): string {
  const record = JSON.parse(line) as { id: string; payload: { event: { usage: unknown } } };
  record.payload.event.usage = usage;
  if (id) record.id = id;
  return JSON.stringify(record);
}

async function writeSessionTree(dataHome: string, sessionId: string): Promise<string> {
  const sessionDir = join(dataHome, "muse", "sessions", "2026", "10", "12", sessionId);
  // Reminder B nested under reminder A: subagent logs are walked at any depth.
  const reminderA = join(sessionDir, "subagent", "1586d93f-83f7-4495-89bb-6063ea8c56de");
  const reminderB = join(reminderA, "subagent", "953220dc-1ee6-4367-b54f-d1e193b3cb5b");
  await mkdir(reminderB, { recursive: true });
  await writeFile(join(sessionDir, "session.jsonl"), `${MAIN_SESSION_LINES.join("\n")}\n`, "utf8");
  await writeFile(join(reminderA, "session.jsonl"), `${REMINDER_A_LINES.join("\n")}\n`, "utf8");
  await writeFile(join(reminderB, "session.jsonl"), `${REMINDER_B_LINES.join("\n")}\n`, "utf8");
  return sessionDir;
}

test("musecode argv runs headless JSON exec with a fixed session id and the prompt after --", () => {
  assert.deepEqual(
    musecodeArgs("--solve the task", "muse-wonder-1.0", SESSION_ID, ["--effort", "high"]),
    [
      "exec",
      "--json",
      "--yolo",
      "--session-id",
      SESSION_ID,
      "--model",
      "muse-wonder-1.0",
      "--effort",
      "high",
      "--",
      "--solve the task",
    ],
  );
  assert.ok(!musecodeArgs("p", "m", SESSION_ID).includes("--no-session-log"));
});

test("musecode run environment disables color and isolates every XDG root", () => {
  assert.deepEqual(musecodeRunEnvironment(), { FORCE_COLOR: "0", NO_COLOR: "1", CI: "1" });
  assert.deepEqual(musecodeRunEnvironment("/harness-musecode-home"), {
    FORCE_COLOR: "0",
    NO_COLOR: "1",
    CI: "1",
    XDG_CONFIG_HOME: "/harness-musecode-home/config",
    XDG_DATA_HOME: "/harness-musecode-home/data",
    XDG_STATE_HOME: "/harness-musecode-home/state",
    XDG_CACHE_HOME: "/harness-musecode-home/cache",
  });
});

test("hasMusecodeExplicitAuth recognizes META_API_KEY", () => {
  assert.equal(hasMusecodeExplicitAuth({}), false);
  assert.equal(hasMusecodeExplicitAuth({ META_API_KEY: "   " }), false);
  assert.equal(hasMusecodeExplicitAuth({ META_API_KEY: "meta-secret" }), true);
});

test("MusecodeAdapter resolves effort from either flag spelling and rejects the rest", async () => {
  for (const effort of ["minimal", "low", "medium", "high", "xhigh", "max", "ultra"]) {
    assert.deepEqual(new MusecodeAdapter({ extraArgs: ["--effort", effort], env: {} }).settings, { effort });
    assert.deepEqual(new MusecodeAdapter({ extraArgs: [`--reasoning-effort=${effort}`], env: {} }).settings, { effort });
  }
  assert.deepEqual(
    new MusecodeAdapter({ extraArgs: ["--effort", "xhigh", "--reasoning-effort", "xhigh"], env: {} }).settings,
    { effort: "xhigh" },
  );
  for (const extraArgs of [
    undefined,
    ["--effort"],
    ["--effort="],
    ["--effort", "none"],
    ["--reasoning-effort", "auto"],
    ["--effort", "high", "--effort", "low"],
    ["--effort", "high", "--reasoning-effort", "max"],
    ["--effort", "high", "-c", "private-config-token"],
    ["--effort", "high", "--config", "private-config-token"],
    ["--effort", "high", "--config=private-config-token"],
  ]) {
    assert.throws(() => new MusecodeAdapter({ extraArgs, env: {} }), (error: Error) => {
      assert.match(error.message, /effort/i);
      assert.doesNotMatch(error.message, /private-config-token/);
      return true;
    });
  }
  for (const extraArgs of [["--effort", "high", "--no-session-log"], ["--effort", "high", "--session-id", SESSION_ID]]) {
    assert.throws(() => new MusecodeAdapter({ extraArgs, env: {} }), /session log/);
  }
  const extraArgs = ["--effort", "high"];
  const adapter = new MusecodeAdapter({ extraArgs, env: {} });
  extraArgs[1] = "private-args-token";
  await assert.rejects(() => adapter.describe({ network: { mode: "none" } }), (error: Error) => {
    assert.match(error.message, /effort/i);
    assert.doesNotMatch(error.message, /private-args-token/);
    return true;
  });
});

test("Muse stream parser reads the completed terminal text and the configured model", () => {
  const stream = parseMusecodeStream(`${STDOUT_COMPLETED_LINES.join("\n")}\n{"truncated":`);
  assert.deepEqual(stream, {
    finalMessage: "Wrote out.txt.",
    modelId: "muse-wonder-1.0",
    terminalSeen: true,
    isError: false,
  });
});

test("Muse stream parser reports a failed terminal reason", () => {
  const stream = parseMusecodeStream(STDOUT_FAILED_LINES.join("\n"));
  assert.equal(stream.terminalSeen, true);
  assert.equal(stream.isError, true);
  assert.equal(
    stream.errorMessage,
    "muse run failed: your API key from META_API_KEY was rejected — update or unset it",
  );
  assert.equal(stream.finalMessage, undefined);
  assert.equal(stream.modelId, "muse-wonder-1.0");
});

test("Muse stream parser falls back to output deltas and flags a run cut short", () => {
  const [, configured, delta, terminal] = STDOUT_COMPLETED_LINES;
  const second = delta!.replace('"text":"Wrote out.txt."', '"text":" Done."');
  const emptyTerminal = terminal!.replace('"text":"Wrote out.txt."', '"text":""');
  assert.equal(parseMusecodeStream([configured, delta, second, emptyTerminal].join("\n")).finalMessage, "Wrote out.txt. Done.");

  const killed = parseMusecodeStream([configured, delta].join("\n"));
  assert.equal(killed.finalMessage, "Wrote out.txt.");
  assert.equal(killed.terminalSeen, false);
  assert.equal(killed.isError, false);

  const cancelled = parseMusecodeStream(terminal!.replace("run.terminal.completed", "run.terminal.cancelled")
    .replace('"terminal":"completed"', '"terminal":"cancelled"'));
  assert.equal(cancelled.isError, true);
  assert.equal(cancelled.errorMessage, "muse run cancelled");
});

test("Muse session usage sums model_completed records only, per model", () => {
  const usage = aggregateMusecodeSessionUsage(
    records([...MAIN_SESSION_LINES, ...REMINDER_A_LINES, ...REMINDER_B_LINES]),
    "muse-wonder-1.0",
  );
  assert.deepEqual(usage, {
    ...EXPECTED_TOTALS,
    usageComplete: true,
    models: [{ modelId: "muse-wonder-1.0", ...EXPECTED_TOTALS }],
  });
  assert.deepEqual(
    aggregateMusecodeSessionUsage(records(MAIN_SESSION_LINES)),
    {
      tokensIn: 21_032,
      tokensOut: 540,
      cacheReadTokens: 19_968,
      cacheCreationTokens: 0,
      usageComplete: true,
      models: [{ modelId: "muse-wonder-1.0", tokensIn: 21_032, tokensOut: 540, cacheReadTokens: 19_968, cacheCreationTokens: 0 }],
    },
    "goal_usage_attribution repeats the quantities and must not be counted",
  );
});

test("Muse session usage dedupes record ids and splits models", () => {
  const spark = withModelCompletedUsage(
    REMINDER_A_LINES[0]!.replace('"model":"muse-wonder-1.0"', '"model":"muse-spark-1.3"'),
    { input_tokens: 900, cached_tokens: 400, cache_write_tokens: 25, output_tokens: 50, reasoning_tokens: 10 },
    "spark-record",
  );
  const usage = aggregateMusecodeSessionUsage(records([
    ...MAIN_SESSION_LINES,
    ...MAIN_SESSION_LINES,
    REMINDER_A_LINES[0]!,
    REMINDER_A_LINES[0]!,
    spark,
  ]));
  assert.equal(usage.usageComplete, true);
  assert.deepEqual(usage.models, [
    // cached_tokens is the cache-read fallback when cache_read_tokens is absent.
    { modelId: "muse-spark-1.3", tokensIn: 500, tokensOut: 50, cacheReadTokens: 400, cacheCreationTokens: 25 },
    { modelId: "muse-wonder-1.0", tokensIn: 21_032 + 4_000, tokensOut: 540 + 300, cacheReadTokens: 19_968 + 8_000, cacheCreationTokens: 0 },
  ]);
  assert.equal(usage.tokensIn, 25_532);
  assert.equal(usage.cacheCreationTokens, 25);
});

test("Muse session usage marks invalid counters incomplete and clamps uncached input", () => {
  const base = REMINDER_A_LINES[0]!;
  const missingOutput = aggregateMusecodeSessionUsage(records([
    withModelCompletedUsage(base, { input_tokens: 10, cache_read_tokens: 0 }, "a"),
  ]));
  assert.equal(missingOutput.usageComplete, false);
  assert.deepEqual(missingOutput.models, []);

  const negativeCache = aggregateMusecodeSessionUsage(records([
    withModelCompletedUsage(base, { input_tokens: 10, output_tokens: 2, cache_read_tokens: -1, cache_write_tokens: {} }, "b"),
  ]));
  assert.equal(negativeCache.usageComplete, false);
  assert.equal(negativeCache.tokensIn, 10);
  assert.equal(negativeCache.cacheReadTokens, 0);
  assert.equal(negativeCache.cacheCreationTokens, 0);

  const overCached = aggregateMusecodeSessionUsage(records([
    withModelCompletedUsage(base, { input_tokens: 10, output_tokens: 2, cache_read_tokens: 15 }, "c"),
  ]));
  assert.equal(overCached.usageComplete, false);
  assert.equal(overCached.tokensIn, 0);
  assert.equal(overCached.cacheReadTokens, 15);
  assert.equal(overCached.tokensOut, 2);

  const overCachedFallback = aggregateMusecodeSessionUsage(records([
    withModelCompletedUsage(base, { input_tokens: 10, output_tokens: 2, cached_tokens: 15 }, "d"),
  ]));
  assert.equal(overCachedFallback.usageComplete, false);
  assert.equal(overCachedFallback.tokensIn, 0);
  assert.equal(overCachedFallback.cacheReadTokens, 15);

  const inconsistentFallback = aggregateMusecodeSessionUsage(records([
    withModelCompletedUsage(base, { input_tokens: 10, output_tokens: 2, cache_read_tokens: 5, cached_tokens: 15 }, "e"),
  ]));
  assert.equal(inconsistentFallback.usageComplete, false);
  assert.equal(inconsistentFallback.tokensIn, 5);
  assert.equal(inconsistentFallback.cacheReadTokens, 5);
});

test("Muse session usage accepts fully cached input from either cache counter", () => {
  const base = REMINDER_A_LINES[0]!;
  for (const cache of [{ cache_read_tokens: 10 }, { cached_tokens: 10 }]) {
    const usage = aggregateMusecodeSessionUsage(records([
      withModelCompletedUsage(base, { input_tokens: 10, output_tokens: 2, ...cache }, "fully-cached"),
    ]));
    assert.equal(usage.usageComplete, true);
    assert.equal(usage.tokensIn, 0);
    assert.equal(usage.cacheReadTokens, 10);
    assert.equal(usage.tokensOut, 2);
  }
});

test("readMusecodeSessionUsage walks the session tree and ignores other sessions and index views", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-musecode-sessions-"));
  try {
    const dataHome = join(root, "data");
    await writeSessionTree(dataHome, SESSION_ID);
    const sessions = join(dataHome, "muse", "sessions");
    const inflated = withModelCompletedUsage(
      MAIN_SESSION_LINES[2]!,
      { input_tokens: 9_999_999, cache_read_tokens: 0, output_tokens: 9_999_999 },
      "decoy",
    );
    await mkdir(join(sessions, ".msp-view-v1", SESSION_ID), { recursive: true });
    await writeFile(join(sessions, ".msp-view-v1", SESSION_ID, "session.jsonl"), `${inflated}\n`, "utf8");
    await mkdir(join(sessions, "2026", "10", "11", "other-session"), { recursive: true });
    await writeFile(join(sessions, "2026", "10", "11", "other-session", "session.jsonl"), `${inflated}\n`, "utf8");

    const usage = await readMusecodeSessionUsage(dataHome, SESSION_ID, "muse-wonder-1.0");
    assert.deepEqual(usage, {
      ...EXPECTED_TOTALS,
      usageComplete: true,
      unloggedChildSessions: 0,
      models: [{ modelId: "muse-wonder-1.0", ...EXPECTED_TOTALS }],
    });

    const missing = await readMusecodeSessionUsage(dataHome, "00000000-0000-4000-8000-000000000000");
    assert.equal(missing.usageComplete, false, "a missing session dir is not a zero-token run");
    assert.equal(missing.tokensIn, 0);
    assert.equal((await readMusecodeSessionUsage(join(root, "no-data"), SESSION_ID)).usageComplete, false);

    await rm(join(sessions, "2026", "10", "12", SESSION_ID, "session.jsonl"));
    const noMain = await readMusecodeSessionUsage(dataHome, SESSION_ID);
    assert.equal(noMain.usageComplete, false, "subagent logs alone do not prove the main session was captured");
    assert.equal(noMain.tokensIn, 2 * 4 * 4_000);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// Child-link records from the same captured main log. The goal-reminder link names
// its log (subagent/1586d93f-…); the skill-reminder link has no log path and no log.
const GOAL_REMINDER_LINK_LINE = "{\"schema_version\":1,\"id\":\"ab773f9a-bb1c-40b2-b89e-0ae9b20abd98\",\"stream\":{\"kind\":\"session\",\"id\":\"01a1317a-0000-7000-8000-000000000003\"},\"sequence\":85,\"recorded_at\":1791831832064643,\"record_type\":\"event\",\"durability\":\"durable\",\"causation_id\":null,\"payload_type\":\"runtime.session\",\"payload_schema_version\":1,\"payload\":{\"event\":{\"child_session_id\":\"1586d93f-83f7-4495-89bb-6063ea8c56de\",\"child_session_log_path\":\"subagent/1586d93f-83f7-4495-89bb-6063ea8c56de/session.jsonl\",\"generation_id\":1,\"kind\":\"memory_reminder_child_session_linked\",\"parent_run_id\":\"c1c3f3c7-f313-497a-a73e-33ee6499e9b5\",\"parent_session_id\":\"01a1317a-0000-7000-8000-000000000003\",\"reminder_agent_id\":\"goal-reminder\",\"task_id\":\"01a1317f-f595-7bc2-bb3b-2735ee439482\",\"task_stream\":{\"id\":\"01a1317f-f595-7bc2-bb3b-2735ee439482\",\"kind\":\"task\"}},\"kind\":\"run\",\"run_id\":\"c1c3f3c7-f313-497a-a73e-33ee6499e9b5\",\"source_run_record_id\":\"b48e14ab-8d7d-415c-a2d5-6b07a4de1c8e\",\"source_run_record_sequence\":34}}";
const SKILL_REMINDER_LINK_LINE = "{\"schema_version\":1,\"id\":\"5b626e15-dd67-4c5d-aa3f-e5e0af0f2cee\",\"stream\":{\"kind\":\"session\",\"id\":\"01a1317a-0000-7000-8000-000000000003\"},\"sequence\":32,\"recorded_at\":1791831831745660,\"record_type\":\"event\",\"durability\":\"durable\",\"causation_id\":null,\"payload_type\":\"runtime.session\",\"payload_schema_version\":1,\"payload\":{\"event\":{\"child_session_id\":\"36e5a5c4-75db-455d-96ae-f1814e429052\",\"generation_id\":1,\"kind\":\"memory_reminder_child_session_linked\",\"parent_run_id\":\"c1c3f3c7-f313-497a-a73e-33ee6499e9b5\",\"parent_session_id\":\"01a1317a-0000-7000-8000-000000000003\",\"reminder_agent_id\":\"skill-reminder\",\"task_id\":\"01a1317f-f4ad-7b53-bc6c-8b3a4d7f483b\",\"task_stream\":{\"id\":\"01a1317f-f4ad-7b53-bc6c-8b3a4d7f483b\",\"kind\":\"task\"}},\"kind\":\"run\",\"run_id\":\"c1c3f3c7-f313-497a-a73e-33ee6499e9b5\",\"source_run_record_id\":\"fcc2fff6-266c-4df8-a607-9befd7004c04\",\"source_run_record_sequence\":14}}";

test("readMusecodeSessionUsage marks usage incomplete when a linked child session left no log", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-musecode-children-"));
  try {
    const dataHome = join(root, "data");
    await writeSessionTree(dataHome, SESSION_ID);
    const mainLog = join(dataHome, "muse", "sessions", "2026", "10", "12", SESSION_ID, "session.jsonl");
    await appendFile(mainLog, `${GOAL_REMINDER_LINK_LINE}\n`, "utf8");
    const logged = await readMusecodeSessionUsage(dataHome, SESSION_ID);
    assert.equal(logged.usageComplete, true, "a linked child with a log is fully captured");
    assert.equal(logged.unloggedChildSessions, 0);

    await appendFile(mainLog, `${SKILL_REMINDER_LINK_LINE}\n`, "utf8");
    const unlogged = await readMusecodeSessionUsage(dataHome, SESSION_ID);
    assert.equal(unlogged.usageComplete, false, "the skill-reminder's calls are not on disk");
    assert.equal(unlogged.unloggedChildSessions, 1);
    assert.equal(unlogged.tokensIn, EXPECTED_TOTALS.tokensIn, "logged usage is still reported");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// A stand-in `muse` binary: records argv/env, writes the fixture session tree
// for the --session-id it was given, then replays a captured stdout stream.
async function writeFakeMuse(root: string): Promise<string> {
  const fixtures = join(root, "fixtures");
  await mkdir(fixtures, { recursive: true });
  // The final answer carries the completion contract.
  await writeFile(join(fixtures, "stdout-completed.jsonl"), `${STDOUT_COMPLETED_LINES.join("\n")}\n`.replace(
    '"terminal":"completed","text":"Wrote out.txt."',
    `"terminal":"completed","text":${JSON.stringify(JSON.stringify({ success: true, outputs: ["answer.txt"] }))}`,
  ), "utf8");
  await writeFile(join(fixtures, "stdout-failed.jsonl"), `${STDOUT_FAILED_LINES.join("\n")}\n`, "utf8");
  await writeFile(join(fixtures, "stdout-killed.jsonl"), `${STDOUT_COMPLETED_LINES.slice(0, 3).join("\n")}\n`, "utf8");
  await writeFile(join(fixtures, "main.jsonl"), `${MAIN_SESSION_LINES.join("\n")}\n`, "utf8");
  await writeFile(join(fixtures, "reminder-a.jsonl"), `${REMINDER_A_LINES.join("\n")}\n`, "utf8");
  await writeFile(join(fixtures, "reminder-b.jsonl"), `${REMINDER_B_LINES.join("\n")}\n`, "utf8");
  const bin = join(root, "fake-muse");
  await writeFile(bin, [
    "#!/bin/sh",
    `fixtures='${fixtures}'`,
    "printf '%s\\n' \"$@\" > \"$PWD/argv.txt\"",
    "sid=''; prev=''",
    "for arg in \"$@\"; do if [ \"$prev\" = \"--session-id\" ]; then sid=\"$arg\"; fi; prev=\"$arg\"; done",
    "printf '%s\\n' \"$XDG_CONFIG_HOME\" \"$XDG_DATA_HOME\" \"$XDG_STATE_HOME\" \"$XDG_CACHE_HOME\" \"${META_API_KEY-<unset>}\" \"$NO_COLOR\" \"$CI\" > \"$PWD/env.txt\"",
    "if [ -f \"$XDG_CONFIG_HOME/muse/auth.json\" ]; then echo has-auth; else echo no-auth; fi > \"$PWD/auth-state.txt\"",
    "mode=$(cat \"$PWD/mode\" 2>/dev/null || echo completed)",
    "dir=\"$XDG_DATA_HOME/muse/sessions/2026/10/12/$sid\"",
    "mkdir -p \"$dir/subagent/a\" \"$dir/subagent/b\"",
    "cp \"$fixtures/main.jsonl\" \"$dir/session.jsonl\"",
    "cp \"$fixtures/reminder-a.jsonl\" \"$dir/subagent/a/session.jsonl\"",
    "cp \"$fixtures/reminder-b.jsonl\" \"$dir/subagent/b/session.jsonl\"",
    "echo 'muse: workspace root: /workspace (cwd default)' >&2",
    "if [ \"$mode\" = hang ]; then exec sleep 30; fi",
    "cat \"$fixtures/stdout-$mode.jsonl\"",
    "if [ \"$mode\" = failed ]; then exit 1; fi",
    "if [ \"$mode\" = killed ]; then exit 143; fi",
    "",
  ].join("\n"), "utf8");
  await chmod(bin, 0o755);
  return bin;
}

function adapterRunInput(workspace: string, logDir: string) {
  return {
    prompt: "solve the task",
    workspaceDir: workspace,
    manifest: {} as never,
    instruction: {} as never,
    env: { runId: "test", logDir },
    secrets: new SecretRegistry(),
  };
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

test("MusecodeAdapter falls back to META_API_KEY and reads usage from the session logs", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-musecode-adapter-"));
  const workspace = join(root, "workspace");
  const emptyHome = join(root, "empty-muse-config");
  await mkdir(workspace);
  await mkdir(emptyHome);
  const bin = await writeFakeMuse(root);
  const adapter = new MusecodeAdapter({
    binPath: bin,
    model: "muse-wonder-1.0",
    extraArgs: ["--effort", "high"],
    homeDir: emptyHome,
    env: { META_API_KEY: "fake-meta-api-key-value" },
  });
  try {
    assert.deepEqual(adapter.settings, { effort: "high" });
    await adapter.describe();
    const result = await adapter.run(adapterRunInput(workspace, join(root, "logs")));

    const argv = (await readFile(join(workspace, "argv.txt"), "utf8")).trim().split("\n");
    assert.deepEqual(argv.slice(0, 3), ["exec", "--json", "--yolo"]);
    assert.equal(argv[3], "--session-id");
    assert.match(argv[4]!, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    assert.deepEqual(argv.slice(5), ["--model", "muse-wonder-1.0", "--effort", "high", "--", "solve the task"]);

    const [configHome, dataHome, stateHome, cacheHome, apiKey, noColor, ci] =
      (await readFile(join(workspace, "env.txt"), "utf8")).split("\n");
    const runHome = dirname(configHome!);
    assert.equal(dataHome, join(runHome, "data"));
    assert.equal(stateHome, join(runHome, "state"));
    assert.equal(cacheHome, join(runHome, "cache"));
    assert.equal(apiKey, "fake-meta-api-key-value");
    assert.equal(noColor, "1");
    assert.equal(ci, "1");
    assert.equal((await readFile(join(workspace, "auth-state.txt"), "utf8")).trim(), "no-auth");
    assert.equal(await exists(runHome), false, "the per-run home is removed after its logs are read");

    assert.equal(result.exitReason, "success");
    assert.equal(result.tokensIn, EXPECTED_TOTALS.tokensIn);
    assert.equal(result.tokensOut, EXPECTED_TOTALS.tokensOut);
    assert.equal(result.cacheReadTokens, EXPECTED_TOTALS.cacheReadTokens);
    assert.equal(result.cacheCreationTokens, 0);
    assert.deepEqual(result.models, [{ modelId: "muse-wonder-1.0", ...EXPECTED_TOTALS }]);
    assert.equal(result.costUsd, 0);
    assert.equal(result.costUsdAvailable, false, "Muse Code records no USD");
    assert.equal(result.usageComplete, undefined);
    assert.equal(result.modelId, "muse-wonder-1.0");
    assert.deepEqual(result.completion, { success: true, outputs: ["answer.txt"] });

    const transcript = await readFile(join(root, "logs", "transcript.ndjson"), "utf8");
    assert.match(transcript, /run\.terminal\.completed/);
    assert.match(await readFile(join(root, "logs", "musecode.stderr.log"), "utf8"), /workspace root/);
  } finally {
    await adapter.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

test("MusecodeAdapter prefers file-backed auth.json and blanks a shell META_API_KEY", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-musecode-file-auth-"));
  const workspace = join(root, "workspace");
  const configRoot = join(root, "muse-config");
  await mkdir(workspace);
  await mkdir(configRoot);
  await writeFile(
    join(configRoot, "auth.json"),
    `${JSON.stringify({ schema_version: 1, providers: { meta: { api_key: "stored-meta-api-key-fixture" } } })}\n`,
    "utf8",
  );
  const bin = await writeFakeMuse(root);
  const priorKey = process.env.META_API_KEY;
  process.env.META_API_KEY = "shell-key-must-not-be-forwarded";
  const adapter = new MusecodeAdapter({ binPath: bin, homeDir: configRoot, extraArgs: ["--effort", "max"] });
  try {
    await adapter.describe();
    const result = await adapter.run(adapterRunInput(workspace, join(root, "logs")));
    const envLines = (await readFile(join(workspace, "env.txt"), "utf8")).split("\n");
    assert.equal(envLines[4], "", "META_API_KEY must be blanked when auth.json exists");
    assert.equal((await readFile(join(workspace, "auth-state.txt"), "utf8")).trim(), "has-auth");
    assert.equal(result.exitReason, "success");
    assert.equal(result.modelId, "muse-wonder-1.0");
  } finally {
    await adapter.dispose();
    if (priorKey === undefined) delete process.env.META_API_KEY;
    else process.env.META_API_KEY = priorKey;
    await rm(root, { recursive: true, force: true });
  }
});

// Shape of the auth.json a macOS `muse login` writes: Keychain-backed metadata, no secret.
const MACOS_KEYCHAIN_AUTH_STUB = {
  schema_version: 2,
  providers: { meta: { mechanism: "oauth", storage: "keychain", obtained_via: "device_code", subs_active: true } },
};

test("musecodeAuthHasInlineCredential accepts stored keys and tokens, not Keychain stubs", () => {
  const auth = (meta: Record<string, unknown>) => JSON.stringify({ schema_version: 1, providers: { meta } });
  assert.equal(musecodeAuthHasInlineCredential(auth({ api_key: "stored-key" })), true);
  assert.equal(musecodeAuthHasInlineCredential(auth({ mechanism: "oauth", access_token: "token", api_key: "minted" })), true);
  assert.equal(musecodeAuthHasInlineCredential(JSON.stringify(MACOS_KEYCHAIN_AUTH_STUB)), false);
  assert.equal(musecodeAuthHasInlineCredential(auth({ api_key: "  " })), false);
  assert.equal(musecodeAuthHasInlineCredential("not json"), false);
});

test("MusecodeAdapter ignores a macOS Keychain auth.json stub and falls back to META_API_KEY", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-musecode-keychain-"));
  const workspace = join(root, "workspace");
  const configRoot = join(root, "muse-config");
  await mkdir(workspace);
  await mkdir(configRoot);
  await writeFile(join(configRoot, "auth.json"), `${JSON.stringify(MACOS_KEYCHAIN_AUTH_STUB)}\n`, "utf8");
  const bin = await writeFakeMuse(root);
  const adapter = new MusecodeAdapter({
    binPath: bin,
    homeDir: configRoot,
    extraArgs: ["--effort", "max"],
    env: { META_API_KEY: "env-meta-api-key-value" },
  });
  try {
    await adapter.describe();
    const result = await adapter.run(adapterRunInput(workspace, join(root, "logs")));
    const envLines = (await readFile(join(workspace, "env.txt"), "utf8")).split("\n");
    assert.equal(envLines[4], "env-meta-api-key-value", "META_API_KEY must be forwarded when auth.json holds no credential");
    assert.equal((await readFile(join(workspace, "auth-state.txt"), "utf8")).trim(), "no-auth", "the stub is not mounted");
    assert.equal(result.exitReason, "success");
  } finally {
    await adapter.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

test("MusecodeAdapter maps a failed terminal to agent_error and a cut-short run to incomplete usage", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-musecode-failure-"));
  const workspace = join(root, "workspace");
  const emptyHome = join(root, "empty-muse-config");
  await mkdir(workspace);
  await mkdir(emptyHome);
  const bin = await writeFakeMuse(root);
  const adapter = new MusecodeAdapter({
    binPath: bin,
    extraArgs: ["--reasoning-effort", "xhigh"],
    homeDir: emptyHome,
    env: { META_API_KEY: "fake-meta-api-key-value" },
  });
  try {
    await writeFile(join(workspace, "mode"), "failed", "utf8");
    const failed = await adapter.run(adapterRunInput(workspace, join(root, "logs-failed")));
    assert.equal(failed.exitReason, "agent_error");
    assert.equal(failed.completionErrors?.[0], "muse run failed: your API key from META_API_KEY was rejected — update or unset it");
    assert.equal(failed.usageComplete, undefined, "a terminal record closes the session logs");

    await writeFile(join(workspace, "mode"), "killed", "utf8");
    const killed = await adapter.run(adapterRunInput(workspace, join(root, "logs-killed")));
    assert.equal(killed.exitReason, "agent_error");
    assert.equal(killed.usageComplete, false, "no terminal record: the logs may lag the model calls");
    assert.equal(killed.tokensIn, EXPECTED_TOTALS.tokensIn, "counters remain diagnostic");

    // Killed by the agent budget: Muse writes no terminal record, so the timeout
    // itself must reach the claim errors (as codex does) to mark a time-limit run.
    await writeFile(join(workspace, "mode"), "hang", "utf8");
    const base = adapterRunInput(workspace, join(root, "logs-timeout"));
    const timedOut = await adapter.run({ ...base, env: { ...base.env, agentTimeoutMs: 1_000 } });
    assert.equal(timedOut.exitReason, "agent_error");
    assert.equal(timedOut.completionErrors?.[0], "[musecode] agent timed out after 1s");
    assert.equal(timedOut.usageComplete, false);
  } finally {
    await adapter.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

test("containerized MusecodeAdapter names both auth options when none is available", async () => {
  const root = await mkdtemp(join(tmpdir(), "metabench-musecode-no-auth-"));
  const adapter = new MusecodeAdapter({ homeDir: root, extraArgs: ["--effort", "high"], env: {} });
  try {
    await assert.rejects(
      () => adapter.run({
        ...adapterRunInput(root, join(root, "logs")),
        network: { mode: "none", containerize: true, allow: [] },
      }),
      /METABENCH_MUSECODE_HOME.*META_API_KEY/s,
    );
  } finally {
    await adapter.dispose();
    await rm(root, { recursive: true, force: true });
  }
});
