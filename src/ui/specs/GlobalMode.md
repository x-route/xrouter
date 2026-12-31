---
kind: component
name: GlobalMode
description: The program-level --json/--quiet/--yes flags every UI primitive must honor.
version: 1
category: input
implementation: src/ui/mode.ts
tests: test/mode.test.ts
tokens: []
---

# GlobalMode

The three program-level output flags, seeded once from an argv pre-scan
before Commander parses anything. Command bodies read them only
through the accessors.

## Visual rules

Not a visual component — but the flags govern every surface:
`--json` swaps tables for raw JSON, `--quiet` drops hint lines while
data stays, `--yes` auto-confirms prompts.

## Behavior

- Accessors MUST be `isJsonMode()`, `isQuietMode()`, `isYesMode()`.
- `setGlobalFlags` MUST merge partials into current state (last call
  wins); `resetGlobalFlags` MUST restore all-false defaults (tests
  call it in finally).
- Defaults MUST be all-false.

## Edge cases

- Primitives responding to a flag (e.g. `printFootnote` under
  `--quiet`) fail their own specs if they ignore it — a component MUST
  NOT special-case the flags object directly; it reads the mode
  module.

## Rendering example

Given `xrouter --quiet models list`:
```
<the table only — no hint lines beneath>
```
