---
kind: component
name: Header
description: The "[xrouter] Title — subtitle" opening line for command output.
version: 1
category: display
implementation: src/ui/header.ts
tests: test/header.test.ts
tokens:
  - bold
  - dim
  - reset
---

# Header

The single opening style shared by command output (`context list`,
`context stats`, `wallet`, `auth status`). Commands with tabular output
SHOULD open with it; commands that print bare sentences (status
errors, step hints) do not.

## Visual rules

- The line MUST read `[xrouter] Title`, bold through `[xrouter] Title`.
- A subtitle MUST follow after ` — ` and be dim, including the dash.
- With a subtitle the shape is `[xrouter] Title — subtitle`; without,
  the line ends at the title.

## Behavior

- Styling MUST come from the stdout palette: a piped/NO_COLOR shell
  renders the same shape with no escapes.
- `renderHeader` MUST be headless (returns the string);
  `printHeader` MUST write exactly one line.

## Edge cases

- Empty/kebab-case titles are the caller's concern; the component
  performs no casing or i18n.

## Rendering example

Given title: "Wallet", subtitle: "balance and earnings in credits"
```
[xrouter] Wallet — balance and earnings in credits
```
