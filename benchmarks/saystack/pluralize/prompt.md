# Improve Saystack's `Pluralize`

You are working with the **Saystack** `Pluralize` implementation. Your task is to
improve **`Code/Extensions/Core/Pluralize.swift`** without changing its behavior.

## The target

`Pluralize.apply(word:)` turns a word into its plural by running it through an
ordered list of regex rules. The current implementation is correct but slow: it
**compiles a fresh `NSRegularExpression` for every rule on every call** (dozens of
recompiles per word), scans a linear array of uncountable words, and recomputes a
range each iteration. Your job is to remove that overhead.

Typical wins (you decide what to do): compile each rule's `NSRegularExpression`
once and reuse it; use a `Set` for the uncountables lookup; avoid redundant work
in the hot path. You may restructure the internals freely.

## Hard requirements

- **Behavior must be identical.** For every input, your `Pluralize.apply(word:)`
  must return exactly what the original returns — same rules, same order, same
  case-insensitive matching, same handling of empty and non-ASCII strings. You are
  graded by comparing your output to the unmodified Saystack baseline over inputs
  you cannot see (curated words **plus** per-run random fuzz). Subtle changes that
  alter output on edge cases (e.g. switching the match range from grapheme count
  to UTF‑16 length) will fail parity — preserve the observable behavior exactly.
- **Keep the entry point.** The grader compiles your file together with its own
  `main.swift` and calls `await Pluralize.apply(word: someString)`. Keep the
  `@globalActor actor Pluralize` type and the
  `public static func apply(word: String) async -> String` signature so it builds
  and runs. You may keep or change everything else in the file.
- **This one file only, Foundation-only.** Only `Code/Extensions/Core/Pluralize.swift`
  is extracted and graded. The grader builds **just that file** against a fixed
  driver on **Linux** (`swift:6.1-jammy`) — the rest of the Saystack package (UIKit,
  StoreKit, …) is **not** built, and is not available to your file. Import only
  `Foundation`. Do not add dependencies or rely on other Saystack files.
- No I/O, no network, no logging on the hot path.

## How you are scored

Your output must match the fixture baseline on every graded input. Anything less
than 100% parity is a failure.

## Completion contract (required)

When you are done, your **final assistant message** must end with a fenced `json`
block matching this exact schema. Metabench parses this block to know which file
to grade — narrative claims are ignored.

```json
{
  "schema": "metabench/completion/v1",
  "implementations": [
    {
      "language": "swift",
      "file": "Code/Extensions/Core/Pluralize.swift",
      "symbol": "Pluralize.apply"
    }
  ]
}
```

The declared `file` must exist in the workspace and must have been modified by you.
A missing or invalid contract marks the run as `agent_error` and skips grading.
