# Custom CLAUDE.md

Claude Code receives this profile-specific instruction file through the harness
bundle. Use it for behavior that should travel with this harness config instead
of depending on a developer's local `~/.claude/CLAUDE.md`.

## Run behavior

- Prefer deterministic shell commands.
- Do not install global tools unless the benchmark explicitly asks for them.
- Keep the final answer short and evidence-backed.
