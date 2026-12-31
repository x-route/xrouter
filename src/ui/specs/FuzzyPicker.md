---
kind: component
name: FuzzyPicker
description: The live-filtered model picker — candidate building, fuzzy ranking, and the raw-mode select.
version: 1
category: navigation
implementation: src/ui/picker.ts
tests: test/picker.test.ts
tokens:
  - cyan
  - dim
  - reset
---

# FuzzyPicker

The arrow-key model picker (`xrouter models set`, wizard model step).
Candidate building and ranking are pure functions; `fuzzySelect` owns
the raw-mode keypress loop.

## Visual rules

- The header line MUST read `? <title> (type to filter, ↑↓ to move,
  Enter to select, Esc to cancel)`.
- The selected row MUST render a cyan `❯` pointer and cyan label with
  its dim detail line; other rows are plain.
- A `recommended` candidate MUST append a dim `(recommended)` suffix.
- No matches MUST render a dim `no matches`; overflow MUST render a
  dim `… N more` line.

## Behavior

- `fuzzySelect` MUST leave stdin exactly as it found it: restore the
  prior raw mode AND hand stdin back **paused** on finish. Leaving it
  resumed keeps the handle open and the process never exits (the
  wizard-hang regression class — MUST NOT reintroduce).
- Ctrl+C MUST exit the process with code 130 (raw mode restored first).
- Escape MUST resolve null; Enter resolves the highlighted candidate.
- Empty candidates MUST resolve null without touching the TTY, and a
  non-TTY stream MUST resolve null rather than render a dead UI.
- Candidate list construction (`buildModelCandidates`) MUST put the
  default family's Auto Route row first and mark it recommended, then
  each family's circuits in catalog order, skipping unavailable or
  disabled circuits.
- Multi-token queries MUST AND across tokens (one unmatching token
  excludes); matching MUST be case-insensitive; ranking: family-id
  prefix > family-id substring > vendor substring > description
  match; ties stay stable in candidate order; exact circuit UID
  resolution wins over fuzzy paths.
- Re-speaking the prompt after a Confirm MUST work — the picker
  resumes stdin itself rather than assuming it arrives resumed.

## Edge cases

- A UID prefix MUST be only a fuzzy match, never exact.
- The visible window keeps the highlighted candidate in view.

## Rendering example

Given query "deep", two matching families, default first:
```
? Select a model (type to filter, ↑↓ to move, Enter to select, Esc to cancel)
  deep█
 ❯ Auto Route — DeepSeek V4.1 Flash (recommended)
     $0.14/$2.10 per 1M · 2.1s · fastest
  alice/deepseek-v4-1
  … 12 more
```
