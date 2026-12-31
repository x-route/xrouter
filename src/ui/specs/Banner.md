---
kind: component
name: Banner
description: The init-wizard banner and completed-step markers.
version: 1
category: display
implementation: src/ui/banner.ts
tests: test/banner.test.ts
tokens:
  - bold
  - dim
  - green
  - reset
---

# Banner

Wizard chrome only: the opening `xrouter <version>` line and the
`✓ <step>` markers. Kept as TS constants so they bundle into the
single-file bin — no runtime asset reads.

## Visual rules

- The banner MUST render a blank line, then bold `xrouter` + plain
  version, then a blank line.
- A completed step MUST render a green `✓` then the step text; a note
  MUST render as a dim trailing `(note)`.

## Behavior

- Styling MUST come from the stdout palette (plain when piped).
- `printStepDone` MUST produce exactly one line.

## Edge cases

- No note MUST leave no trailing parenthesis/space.

## Rendering example

```
xrouter 0.5.3+2026

✓ Log in to ModelWorks (already connected)
```
