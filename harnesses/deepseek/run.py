#!/usr/bin/env python3
"""Run DeepSeek Harness headlessly through OpenRouter for Metabench.

The final event contains the assistant's completion contract. Token accounting
comes from all fresh plaintext session journals, including retry attempts and
subagents; the parent-only stdout projection is a diagnostic fallback. dsh does
not expose provider dollar accounting, so cost_usd is never fabricated.
"""

from __future__ import annotations

import json
import math
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile

DEFAULT_MODEL = "openrouter/deepseek/deepseek-v4.1-flash"
TOKEN_KEYS = ("tokens_in", "tokens_out", "cache_read_tokens", "cache_creation_tokens")


def main() -> int:
    remove_run_file()
    clear_sessions_dir()
    prompt = sys.stdin.read()
    if not prompt.strip():
        print("metabench-deepseek: empty prompt", file=sys.stderr)
        return 1
    if not os.environ.get("OPENROUTER_API_KEY", "").strip():
        print("metabench-deepseek: OPENROUTER_API_KEY is not set", file=sys.stderr)
        return 1

    model = os.environ.get("METABENCH_HARNESS_MODEL", "").strip() or DEFAULT_MODEL
    model_id = model[len("openrouter/"):] if model.startswith("openrouter/") else model
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]*/[A-Za-z0-9][A-Za-z0-9._:-]*", model_id):
        print("metabench-deepseek: model must be an OpenRouter vendor/model id", file=sys.stderr)
        return 1

    with tempfile.TemporaryDirectory(prefix="metabench-deepseek-") as home:
        sessions = Path(home) / "sessions"
        patch = profile_patch(model_id, sessions)
        (Path(home) / "cordis.patch.yml").write_text(json.dumps(patch), encoding="utf-8")
        env = dict(os.environ)
        env.update({
            "DSH_HOME": home,
            "DSH_PERMISSION_MODE": "danger-full-access",
            "DSH_TELEMETRY_DISABLED": "1",
        })
        try:
            proc = subprocess.run(
                ["dsh", "--profile", "headless", "--json"],
                input=prompt,
                text=True,
                capture_output=True,
                env=env,
            )
        except OSError as error:
            remove_run_file()
            clear_sessions_dir()
            write_usage(empty_usage(False))
            print(f"metabench-deepseek: could not launch dsh: {error}", file=sys.stderr)
            return 1
        if proc.stderr:
            sys.stderr.write(proc.stderr)
        remove_run_file()
        clear_sessions_dir()
        events, stream_valid = parse_events(proc.stdout)
        final = next((event for event in reversed(events)
                      if event.get("type") == "final" and isinstance(event.get("text"), str)
                      and event["text"].strip()), None)
        if final is not None:
            answer = final["text"]
            sys.stdout.write(answer)
            if not answer.endswith("\n"):
                sys.stdout.write("\n")
        else:
            print("metabench-deepseek: dsh emitted no final answer", file=sys.stderr)

        usage = journal_usage(sessions)
        if usage is None:
            usage = stream_usage(events, "openrouter/" + model_id)
        if proc.returncode != 0 or not stream_valid or final is None:
            usage["usage_complete"] = False
        write_usage(usage)
        write_sessions(proc.stdout, sessions)
        return proc.returncode if proc.returncode != 0 else (0 if final is not None else 1)


def profile_patch(model_id: str, sessions: Path) -> list[dict]:
    # JSON is valid YAML. Keep secrets in the environment, referenced by name.
    model_config = {"id": model_id, "reasoningEfforts": {"off": None, "max": "max"}}
    if model_id == "deepseek/deepseek-v4.1-flash":
        # This release predates V4.1 in pi-ai's bundled catalog. The context
        # capacity is from OpenRouter's public models API. Keep dsh's existing
        # output default: an explicit maxTokens also reserves that full amount
        # from the context before compaction and caps every model request.
        model_config["contextWindow"] = 1048576
    return [
        {"id": "agent-default-model", "config": {
            "provider": "openrouter", "model": model_id, "reasoningEffort": "max",
        }},
        {"id": "llm-pi-ai", "config": {"providers": {"openrouter": {
            "apiKeyEnv": "OPENROUTER_API_KEY",
            "api": "openai-completions",
            "baseURL": "https://openrouter.ai/api/v1",
            "reasoning": "max",
            "models": [model_config],
        }}}},
        {"id": "session-persistence-jsonl", "config": {
            "root": str(sessions), "compression": "none",
        }},
        # The title helper makes an auxiliary LLM call but drops its usage.
        # A one-shot benchmark needs no generated sidebar title.
        {"id": "session-title-llm", "disabled": True},
    ]


def parse_events(stdout: str) -> tuple[list[dict], bool]:
    events = []
    valid = True
    for line in stdout.splitlines():
        if not line.strip():
            continue
        try:
            event = json.loads(line)
            if not isinstance(event, dict):
                raise ValueError("event is not an object")
            events.append(event)
        except (json.JSONDecodeError, ValueError):
            valid = False
    return events, valid


def journal_usage(sessions: Path) -> dict | None:
    files = sorted(sessions.rglob("*.jsonl"))
    if not files:
        return None
    body = empty_usage(True)
    models: dict[str, dict] = {}
    seen = set()
    child_ids = set()
    attempts = 0
    try:
        for path in files:
            rows = [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines()]
            if not rows or not isinstance(rows[0], dict):
                raise ValueError("missing session header")
            header, events = rows[0], rows[1:]
            identity = header.get("id")
            if (header.get("type") != "session" or type(header.get("version")) is not int
                    or header["version"] != 4 or type(header.get("isSeeded")) is not bool
                    or not isinstance(identity, str) or not identity or identity in seen):
                raise ValueError("unsupported or duplicated session header")
            seen.add(identity)
            if any(not isinstance(event, dict) or type(event.get("seq")) is not int
                   or event["seq"] != index or not isinstance(event.get("data"), dict)
                   for index, event in enumerate(events)):
                raise ValueError("invalid session event sequence")
            cut = 0
            if header.get("isSeeded") is True:
                markers = [index for index, event in enumerate(events)
                           if event.get("type") == "session/end-seed" and event["data"].get("inherited") is True]
                if not markers:
                    raise ValueError("seeded session has no inherited boundary")
                cut = markers[-1] + 1
            current_model = None
            open_steps = set()
            open_turns = set()
            pending_compactions = set()
            saw_turn_end = False
            saw_request = False
            session_attempts = 0
            for index, event in enumerate(events):
                data = event["data"]
                kind = event.get("type")
                if kind == "request/header":
                    config = data.get("header", {}).get("config", {})
                    current_model = model_name(config)
                elif kind == "request/context":
                    current_model = model_name(data)
                if index < cut:
                    continue
                if kind in ("request/header", "request/context"):
                    saw_request = True
                if kind == "turn/start":
                    open_turns.add(data.get("turn"))
                elif kind == "step/start":
                    open_steps.add((data.get("turn"), data.get("step")))
                    open_turns.add(data.get("turn"))
                elif kind == "step/end":
                    open_steps.discard((data.get("turn"), data.get("step")))
                elif kind == "turn/end":
                    saw_turn_end = True
                    open_turns.discard(data.get("turn"))
                elif kind == "subagent/catalog":
                    child_ids.add(data.get("childId"))
                elif kind == "compaction/start":
                    pending_compactions.add(data.get("compactionId"))
                elif kind == "compaction/end":
                    if data.get("error") is not None:
                        body["usage_complete"] = False
                if kind in ("assistant/message", "assistant/attempt", "compaction/summary"):
                    if kind == "compaction/summary":
                        pending_compactions.discard(data.get("compactionId"))
                        if data.get("llmStreamCall") is not True:
                            continue
                    attempts += 1
                    session_attempts += 1
                    if kind != "compaction/summary":
                        open_turns.add(data.get("turn"))
                    sample = data.get("usage") if kind != "assistant/attempt" else None
                    if sample is None:
                        sample = attempt_usage(data.get("stream"))
                    identity_model = current_model
                    if kind == "assistant/message":
                        identity_model = model_name(data.get("message", {}).get("source", {})) or current_model
                    elif kind == "compaction/summary":
                        identity_model = model_name(data)
                    if sample is None or identity_model is None:
                        body["usage_complete"] = False
                        continue
                    counts, complete = canonical_usage(sample)
                    if not complete:
                        body["usage_complete"] = False
                    target = models.setdefault(identity_model, {"model": identity_model, **empty_counts()})
                    add_counts(body, counts)
                    add_counts(target, counts)
            if open_steps or open_turns or pending_compactions or (session_attempts and not saw_turn_end) or (saw_request and not session_attempts):
                body["usage_complete"] = False
        if not attempts or not child_ids.issubset(seen):
            body["usage_complete"] = False
        if models:
            body["models"] = list(models.values())
        return body
    except (OSError, UnicodeError, json.JSONDecodeError, TypeError, ValueError, AttributeError):
        return None


def attempt_usage(stream: object) -> dict | None:
    if not isinstance(stream, list):
        return None
    for record in reversed(stream):
        if isinstance(record, dict) and record.get("type") == "chunk":
            chunk = record.get("chunk")
            if isinstance(chunk, dict) and chunk.get("type") == "usage":
                return chunk.get("usage")
    return None


def model_name(route: object) -> str | None:
    if not isinstance(route, dict):
        return None
    provider, model = route.get("provider"), route.get("model")
    if not isinstance(provider, str) or not provider or not isinstance(model, str) or not model:
        return None
    return provider + "/" + model


def stream_usage(events: list[dict], model: str) -> dict:
    body = empty_usage(False)
    for event in events:
        if event.get("type") == "status" and event.get("phase") == "step_end":
            try:
                counts, _complete = canonical_usage(event.get("usage"))
                add_counts(body, counts)
            except (TypeError, ValueError):
                continue
    if any(body[key] for key in TOKEN_KEYS):
        body["models"] = [{"model": model, **{key: body[key] for key in TOKEN_KEYS}}]
    return body


def canonical_usage(sample: object) -> tuple[dict, bool]:
    if not isinstance(sample, dict):
        raise TypeError("usage is not an object")
    counts = empty_counts()
    complete = True
    for source, target, optional in (
        ("inputTokens", "tokens_in", False),
        ("outputTokens", "tokens_out", False),
        ("cacheReadTokens", "cache_read_tokens", True),
        ("cacheWriteTokens", "cache_creation_tokens", True),
    ):
        try:
            counts[target] = nonnegative(sample.get(source, 0) if optional else sample[source])
        except (KeyError, TypeError, ValueError):
            complete = False
    return counts, complete


def nonnegative(value: object) -> int | float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise TypeError("usage field is not a number")
    if value < 0 or not math.isfinite(value):
        raise ValueError("usage field is not a finite nonnegative number")
    return value


def empty_counts() -> dict:
    return dict.fromkeys(TOKEN_KEYS, 0)


def empty_usage(complete: bool) -> dict:
    return {**empty_counts(), "usage_complete": complete}


def add_counts(target: dict, counts: dict) -> None:
    for key in TOKEN_KEYS:
        target[key] += counts[key]
        nonnegative(target[key])


def remove_run_file() -> None:
    path = os.environ.get("METABENCH_RUN", "").strip()
    if path:
        try:
            candidate = Path(path)
            if candidate.is_dir() and not candidate.is_symlink():
                shutil.rmtree(path)
            else:
                os.remove(path)
        except FileNotFoundError:
            pass


def write_usage(body: dict) -> None:
    path = os.environ.get("METABENCH_RUN", "").strip()
    if path:
        Path(path).parent.mkdir(parents=True, exist_ok=True)
        Path(path).write_text(json.dumps(body), encoding="utf-8")


def clear_sessions_dir() -> None:
    path = os.environ.get("METABENCH_SESSIONS_DIR", "").strip()
    if path:
        try:
            candidate = Path(path)
            if candidate.is_dir() and not candidate.is_symlink():
                shutil.rmtree(path)
            else:
                os.remove(path)
        except FileNotFoundError:
            pass


def write_sessions(stdout: str, sessions: Path) -> None:
    raw_dest = os.environ.get("METABENCH_SESSIONS_DIR", "").strip()
    if not raw_dest:
        return
    dest = Path(raw_dest)
    try:
        if stdout:
            dest.mkdir(parents=True, exist_ok=True)
            (dest / "stream.ndjson").write_text(stdout, encoding="utf-8")
        if sessions.is_dir() and not sessions.is_symlink():
            for root, dirs, files in os.walk(sessions, followlinks=False):
                root_path = Path(root)
                dirs[:] = [d for d in sorted(dirs) if not (root_path / d).is_symlink()]
                rel_dir = root_path.relative_to(sessions)
                for name in sorted(files):
                    src_file = root_path / name
                    if src_file.is_symlink() or not src_file.is_file():
                        continue
                    target_file = dest / "journals" / rel_dir / name
                    target_file.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copyfile(src_file, target_file, follow_symlinks=False)
    except OSError:
        pass


if __name__ == "__main__":
    sys.exit(main())
