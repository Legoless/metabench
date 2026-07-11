# Metabench skills

Resharable **Claude Code authoring skills** for working *on* Metabench — scaffolding
new benchmarks and harness configs. They encode the manifest schema, shell contracts,
isolation model, and consistency knobs so the structure stays correct and current.

> Distinct from **harness skills**: those are `SKILL.md` dirs loaded *into* a harness
> under test (see AGENTS.md “Harness plugins & skills”). The skills here are for the
> human/agent authoring the repo, loaded by your editor's Claude Code.

This folder is the source of truth. Install it into a tool with the bundled installer;
edit a `SKILL.md` and re-run to update an install.

## Install

```bash
./skills/install.sh              # ~/.claude/skills      (Claude Code, global — everywhere)
./skills/install.sh --project    # <repo>/.claude/skills (auto-load while working in this repo)
./skills/install.sh --agents     # ~/.agents/skills      (then run the sync-skills skill for Cursor/Antigravity)
./skills/install.sh --dest DIR   # an explicit skills directory
./skills/install.sh --list       # list the skills in this bundle
```

Installs are copies and idempotent. `<repo>/.claude/skills` is gitignored (a local
install target) — run `--project` after cloning to get in-repo auto-load.

## Skills

- **create-benchmark** — scaffold `benchmarks/<suite>/<task>/`: manifest, respond/judge
  (/oracle) + perf shell contracts, Docker isolation, network/sandbox, and validation.
- **create-harness-config** — configure/register a built-in harness: plugins, MCP,
  skills, model, and automatic auth from environment, caller `.env`, or a standard CLI login.
- **create-custom-harness** — bundle another agent CLI, including its Dockerfile,
  command, provider allowlist, and optional secret `envFile`/`authEnv` inputs.

## Adding a skill to the bundle

Drop a `skills/<name>/SKILL.md` (YAML frontmatter `name` + `description`, then the
body). The installer auto-discovers any immediate subdir containing a `SKILL.md`.
