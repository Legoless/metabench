---
name: oh-my-codex
description: Apply the oh-my-codex Metabench profile when Codex solves a benchmark task.
---

# oh-my-codex Metabench profile

Use this skill when Codex is running inside a Metabench harness container.

## Rules

- Follow the benchmark prompt before any general preference.
- Keep changes inside the mounted workspace.
- Prefer the smallest direct implementation that satisfies the task.
- Run the validation command from the benchmark before finishing.
