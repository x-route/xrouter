---
kind: component
name: Confirm
description: Yes/no prompts plus the preview→confirm confirmAction contract for destructive commands.
version: 1
category: input
implementation: src/ui/confirm.ts
tests: test/confirm.test.ts
tokens:
  - dim
  - reset
---

# Confirm

The only confirmation path in xrouter (login flows, wallet checkout,
and — through `confirmAction` — destructive commands like
`context purge` and `auth logout`).

## Visual rules

- Preview lines MUST render dim, one console.log line each, before the
  question.

## Behavior

- `confirm(question)` MUST answer no on EOF/closed stdin — it MUST NOT
  hang on a prompt that can never be answered.
- The global `--yes` flag MUST short-circuit to true without reading
  stdin.
- Accepted answers are exactly `y` and `yes`, case-insensitive,
  trimmed; everything else (including empty) answers no.
- `confirmAction` MUST return the **same value reference** it was given
  on yes — the previewed value IS the executed value; callers MUST
  consume what it hands back and MUST NOT re-derive.
- Decline, EOF, or `--yes`-less piped runs MUST return null — callers
  then abort with an explicit line (e.g. "Aborted — nothing purged.").

## Edge cases

- The readline close handler racing the pending question MUST NOT
  surface as an unhandled rejection.
- A preview list of zero/absent lines MUST print nothing extra.

## Rendering example

Given preview lines and question:
```
  ses-a — 34 message(s), deepseek-v4.1-flash
Raw shadow transcripts and frozen compartments are permanently deleted...
Purge 1 context session(s)? (y/n):
```
