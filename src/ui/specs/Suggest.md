---
kind: component
name: Suggest
description: argv pre-scan for global flags plus unknown-command did-you-mean suggestions.
version: 1
category: input
implementation: src/ui/suggest.ts
tests: test/suggest.test.ts
tokens: []
---

# Suggest

Because bare `xrouter` launches the default agent, Commander never sees
a typo like `xrouter modles list` — this module pre-scans argv: collect
program-level flags before the first subcommand, then suggest the
intended command when the first positional is unknown.

## Visual rules

- Suggestions MUST render as a `did you mean` line naming one
  top-level command.

## Behavior

- `scanGlobalArgv` MUST collect `--json`, `--quiet`, `--yes` and
  `--api-base <url>` wherever they appear before the first
  subcommand; unknown flags MUST be skipped (next positional wins);
  a bare launch MUST yield no positional and no flags.
- `--` MUST stop the scan (the default agent's args are passthrough).
- `suggestCommand` MUST resolve: a unique prefix match first, then
  Levenshtein distance ≤ 2; anything farther MUST produce no
  suggestion.
- `TOP_LEVEL_COMMANDS` MUST stay the full command table (context
  group, metrics, optimize, logs, ...) — a new top-level command MUST
  be added here in the same commit.

## Edge cases

- A typo with no prefix match but distance ≤ 2 still suggests.
- `--api-base` consumes exactly its URL value token.

## Rendering example

Given argv `xrouter --json modles list`:
```
xrouter: unknown command "modles" — did you mean "models"?
```
