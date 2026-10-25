#!/usr/bin/env python3
"""Headless Cursor Agent wrapper for Metabench.

Reads the task prompt on stdin, runs `cursor-agent -p` so file edits are
applied, prints the assistant's final text (the completion contract) to
stdout, and writes token usage to $METABENCH_RUN when the CLI reports it.
Cursor does not emit a machine-readable dollar figure, so cost_usd is omitted.
"""

from __future__ import annotations

import json
import os
from pathlib import Path
import shutil
import subprocess
import sys

DEFAULT_MODEL = "grok-4.7-xhigh"
USAGE_KEYS = ("inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens")


def main() -> int:
    prompt = sys.stdin.read()
    if not prompt.strip():
        print("metabench-cursor: empty prompt", file=sys.stderr)
        return 1
    if not os.environ.get("CURSOR_API_KEY", "").strip():
        print("metabench-cursor: CURSOR_API_KEY is not set", file=sys.stderr)
        return 1

    model = os.environ.get("METABENCH_HARNESS_MODEL", "").strip() or DEFAULT_MODEL
    proc = subprocess.run(
        [
            "cursor-agent",
            "-p",
            "--force",
            "--trust",
            "--sandbox",
            "disabled",
            "--output-format",
            "json",
            "--model",
            model,
        ],
        input=prompt,
        text=True,
        capture_output=True,
    )
    if proc.stderr:
        sys.stderr.write(proc.stderr)
    # $METABENCH_RUN and $METABENCH_SESSIONS_DIR sit in the agent-writable
    # workspace: drop anything the agent planted there so only wrapper output survives.
    remove_run_file()
    clear_sessions_dir()

    payload = parse_result(proc.stdout)
    if isinstance(payload, dict) and isinstance(payload.get("result"), str):
        text = payload["result"]
        sys.stdout.write(text)
        if not text.endswith("\n"):
            sys.stdout.write("\n")
    elif proc.stdout:
        sys.stdout.write(proc.stdout)

    write_usage(payload, model)
    write_session_response(proc.stdout)
    return proc.returncode if proc.returncode is not None else 1


def parse_result(stdout: str) -> dict | None:
    raw = stdout.strip()
    if not raw:
        return None
    try:
        parsed = json.loads(raw)
    except json.JSONDecodeError:
        return None
    return parsed if isinstance(parsed, dict) else None


def remove_run_file() -> None:
    path = os.environ.get("METABENCH_RUN", "").strip()
    if not path:
        return
    try:
        os.remove(path)
    except FileNotFoundError:
        pass


def clear_sessions_dir() -> None:
    path = os.environ.get("METABENCH_SESSIONS_DIR", "").strip()
    if not path:
        return
    try:
        candidate = Path(path)
        if candidate.is_dir() and not candidate.is_symlink():
            shutil.rmtree(path)
        else:
            os.remove(path)
    except FileNotFoundError:
        pass


def write_session_response(stdout: str) -> None:
    raw_dest = os.environ.get("METABENCH_SESSIONS_DIR", "").strip()
    if not raw_dest or not stdout.strip():
        return
    try:
        dest = Path(raw_dest)
        dest.mkdir(parents=True, exist_ok=True)
        (dest / "response.json").write_text(stdout, encoding="utf-8")
    except OSError:
        pass


def write_usage(payload: dict | None, model: str) -> None:
    path = os.environ.get("METABENCH_RUN", "").strip()
    if not path or not isinstance(payload, dict):
        return
    usage = payload.get("usage")
    if not isinstance(usage, dict) or any(key not in usage for key in USAGE_KEYS):
        return
    try:
        tokens_in = nonnegative(usage["inputTokens"])
        tokens_out = nonnegative(usage["outputTokens"])
        cache_read = nonnegative(usage["cacheReadTokens"])
        cache_write = nonnegative(usage["cacheWriteTokens"])
    except (TypeError, ValueError):
        return

    body = {
        "tokens_in": tokens_in,
        "tokens_out": tokens_out,
        "cache_read_tokens": cache_read,
        "cache_creation_tokens": cache_write,
        "models": [
            {
                "model": model,
                "tokens_in": tokens_in,
                "tokens_out": tokens_out,
                "cache_read_tokens": cache_read,
                "cache_creation_tokens": cache_write,
            }
        ],
    }
    parent = os.path.dirname(path)
    if parent:
        os.makedirs(parent, exist_ok=True)
    with open(path, "w", encoding="utf-8") as handle:
        json.dump(body, handle)


def nonnegative(value: object) -> int | float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise TypeError("usage field is not a number")
    if value < 0 or value != value or value == float("inf"):
        raise ValueError("usage field is not a finite nonnegative number")
    return value


if __name__ == "__main__":
    sys.exit(main())
