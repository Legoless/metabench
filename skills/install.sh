#!/usr/bin/env bash
# Install the metabench authoring skills (this bundle) into an AI coding tool's
# skill directory. Resharable: clone metabench, run this, and the skills are
# available. Each immediate subdir here containing a SKILL.md is a skill.
#
# Usage:
#   ./skills/install.sh                 # -> ~/.claude/skills   (Claude Code, global)
#   ./skills/install.sh --project       # -> <repo>/.claude/skills (in-repo auto-load)
#   ./skills/install.sh --agents        # -> ~/.agents/skills   (then run the sync-skills skill)
#   ./skills/install.sh --dest <dir>    # -> an explicit skills directory
#   ./skills/install.sh --list          # list the skills in this bundle and exit
#
# Targets are copies (idempotent — re-running overwrites). The bundle here stays
# the source of truth; edit a SKILL.md and re-run to update an install.
set -euo pipefail

BUNDLE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${BUNDLE}/.." && pwd)"
DEST=""
TARGET="claude"

usage() { sed -n '2,14p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; }

while [ $# -gt 0 ]; do
  case "$1" in
    --claude)  TARGET="claude" ;;
    --project) TARGET="project" ;;
    --agents)  TARGET="agents" ;;
    --dest)    TARGET="dest"; DEST="${2:?--dest needs a directory}"; shift ;;
    --list)    TARGET="list" ;;
    -h|--help) usage; exit 0 ;;
    *) echo "unknown arg: $1" >&2; usage; exit 2 ;;
  esac
  shift
done

# Discover skills: immediate subdirs with a SKILL.md.
skills=()
for d in "${BUNDLE}"/*/; do
  [ -f "${d}SKILL.md" ] && skills+=("$(basename "${d}")")
done
if [ "${#skills[@]}" -eq 0 ]; then echo "no skills found in ${BUNDLE}" >&2; exit 1; fi

if [ "${TARGET}" = "list" ]; then
  printf '%s\n' "${skills[@]}"
  exit 0
fi

case "${TARGET}" in
  claude)  DEST="${HOME}/.claude/skills" ;;
  project) DEST="${REPO_ROOT}/.claude/skills" ;;
  agents)  DEST="${HOME}/.agents/skills" ;;
  dest)    : "${DEST:?--dest needs a directory}" ;;
esac

mkdir -p "${DEST}"
for name in "${skills[@]}"; do
  rm -rf "${DEST:?}/${name}"
  cp -R "${BUNDLE}/${name}" "${DEST}/${name}"
  echo "installed: ${name} -> ${DEST}/${name}"
done
echo "done (${#skills[@]} skill(s)) -> ${DEST}"
if [ "${TARGET}" = "agents" ]; then
  echo "tip: run the 'sync-skills' skill to propagate these to Cursor / Antigravity."
fi
