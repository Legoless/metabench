#!/usr/bin/env python3
import json
import os
from pathlib import Path
import sys


def main() -> int:
    workspace = Path(os.environ.get("METABENCH_WORKSPACE", "/workspace"))
    files = {}
    missing = []
    for rel in sys.argv[1:]:
        path = workspace / rel
        if path.is_file():
            files[rel] = path.read_text(encoding="utf-8")
        else:
            missing.append(rel)
    payload = {
        "files": files,
        "missing": missing,
        "workspace_history_stripped": not (workspace / ".git").exists(),
    }
    Path(os.environ["METABENCH_OUT"]).write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
