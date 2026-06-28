# Global AGENTS.md

This harness runs as an OMX-aware Codex profile. Treat the benchmark prompt as
the source of truth, keep edits scoped to the workspace, and verify with the
commands provided by the benchmark before reporting completion.

## Operating rules

- Do not read outside the provided workspace during the solve phase.
- Prefer small, direct changes over new abstractions.
- Record the files changed and the validation command used.
- If a benchmark exposes Docker-backed grading, assume the final check will run
  in that isolated environment.
