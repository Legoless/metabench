# Diagnostic task

Write a file named `hello.txt` in the current working directory whose **only contents** are the lowercase word:

```
hello
```

No trailing newline, no surrounding quotes, no other text. The file's bytes should be exactly 5 bytes: `h`, `e`, `l`, `l`, `o`.

This is a diagnostic benchmark to verify the metabench harness adapter works end-to-end.

## Completion contract (required)

When you are done, your **final assistant message** must end with a fenced `json` block matching this exact schema. Metabench parses this block to know which files to test — narrative claims are ignored.

```json
{
  "schema": "metabench/completion/v1",
  "implementations": [
    { "language": "text", "file": "hello.txt" }
  ]
}
```

Every declared `file` must exist on disk in the workspace and must have been added or modified by you. Missing or invalid contracts mark the run as `agent_error` and skip testing.
