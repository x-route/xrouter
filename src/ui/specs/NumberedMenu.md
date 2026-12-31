---
kind: component
name: NumberedMenu
description: The Abacus-style numbered selection menu — renderMenu layout plus promptMenu.
version: 1
category: navigation
implementation: src/ui/menu.ts
tests: test/menu.test.ts
tokens:
  - bold
  - dim
  - green
  - reset
---

# NumberedMenu

The numbered choice list for the harness picker, model fallbacks, and
`agent set`. Rows are numbered; Enter takes the default; a badge
column aligns on the right.

## Visual rules

- The menu MUST open with a blank line, then the bold title, then an
  optional dim note line.
- Each row MUST be `<n>  <bold label><dim detail-padded><badge>`.
- When any row carries a badge, ALL rows MUST pad details to a shared
  width so badges align in one right-side column.
- A `recommended` badge MUST render green — the one accent a row can
  carry, findable at a glance; other badges (and absent badges) MUST
  stay dim.
- When piped (no color), the identical layout MUST hold with no
  escapes, and untrimmed row lengths MUST stay equal.

## Behavior

- Bare Enter or EOF MUST take the default row (index given by the
  caller, visually pre-selected in the prompt).
- A typed number MUST select that row; `--yes` MUST short-circuit to
  the default without asking.
- Invalid input (out of range, non-numeric, empty with no default
  path) MUST re-ask until a valid answer arrives.
- Zero rows MUST resolve to null without prompting.

## Edge cases

- The reassurance line under the title ("xrouter provides the models —
  ...") SHOULD stay dim and MUST survive piping.

## Rendering example

Given title "Choose your harness", rows opencode (recommended) /
opencode-desktop / abacus:
```

Choose your harness
1  opencode         Launch OpenCode with ModelWorks circuits    recommended
2  opencode-desktop Launch the OpenCode desktop app
3  abacus           Launch Abacus (Empero) with a named provider

  › Harness [1]:
```
