---
kind: component
name: Table
description: The one table engine — headless renderTableLines plus printTable/printFootnote wrappers.
version: 1
category: display
implementation: src/ui/table.ts
tests: test/table.test.ts
tokens:
  - dim
  - reset
---

# Table

Every tabular surface in xrouter renders through this engine (models
list, wallet, context tables, the exit summary). One engine, one
behavior — table code anywhere else MUST NOT exist.

## Visual rules

- Column widths MUST be dynamic: the natural width of a column is the
  longest of header, values, and (if present) its totals cell.
- Totals cells MUST widen their column rather than truncate — a
  long "0.207 cr billed (wallet)" MUST NOT lose its tail to a column
  whose data only ever held "—".
- Padding MUST count the ANSI-visible length (escape bytes excluded),
  so colored values (dim uids, flagged states) keep alignment.
- Numeric columns SHOULD be right-aligned via `align: "right"`.
- A totals row MUST render under a second `─`-separator.

## Behavior

- `renderTableLines` MUST be headless: returns string[], no printing,
  no stream access.
- Piped stdout (no `columns`) MUST keep natural widths and never
  truncate — machines and `less` get full data.
- On narrow terminals only columns marked `truncatable` MUST shrink
  (down to `minWidth`, default 10) and truncated tails MUST end with `…`.
- Every line MUST have trailing whitespace trimmed (diffable pipes).
- `printFootnote` MUST render one blank line above the block and nothing
  at all when `--quiet` is set or no lines are passed.

## Edge cases

- A column with zero values MUST derive its width from the header.
- Empty totals cells (`null`) render empty but keep the row's alignment.

## Rendering example

Given:
```
columns: Date [2026-12-14, 2026-12-13], Credits [+20, -0.05]
```

Output:
```
Date        Credits
──────────  ───────
2026-12-14  +20
2026-12-13  -0.05
```
