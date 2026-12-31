---
kind: component
name: Tokens
description: The 16-slot semantic color palette and its TTY/NO_COLOR/FORCE_COLOR gating.
version: 1
category: display
implementation: src/ui/color.ts
tests: test/color.test.ts
tokens:
  - bold
  - dim
  - underline
  - green
  - red
  - yellow
  - cyan
  - blue
  - magenta
  - white
  - gray
  - brightGreen
  - brightBlue
  - brightCyan
  - brightMagenta
  - reset
---

# Tokens

The single ANSI palette every output surface picks from
(`palette(stream)`). Tokens define **meaning, not decoration**: a slot is
chosen because of what the value says, never for variety.

## Visual rules

- Slots MUST mean: `green` = good news / success / money in;
  `yellow` = watch / worth noticing; `red` = act now / failure;
  `bold` = titles and emphasis; `dim` = de-emphasis (subtitles, metadata,
  percentages); `gray` = timestamps and neutral ids; bright variants =
  hierarchy within one hue on interactive surfaces.
- Colored values MUST NOT replace content: stripping every escape MUST
  leave the message complete (plain-render first, color after).

## Behavior

- Gating precedence MUST be `NO_COLOR` > `FORCE_COLOR` > TTY detection.
- Every slot MUST exist in both the colored (FULL) and piped (PLAIN)
  tables with identical key sets — a slot that opens in one but not the
  other is the "missing colors" bug class and MUST fail the suite.
- When colored, every slot MUST be a non-empty ANSI escape; when piped,
  every slot MUST be the empty string so output stays diffable.

## Edge cases

- A stream with `isTTY !== true` (piped, file, CI) MUST receive PLAIN.
- `FORCE_COLOR=0` MUST behave as unset.

## Rendering example

Given a TTY:
```
[32m265072[0m   (green: the saving worth spotting)
```
Piped:
```
265072
```
