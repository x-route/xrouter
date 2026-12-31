---
kind: component
name: ErrorNotice
description: The shared CLI error surface — print-once rate-limit/catalog failure notices.
version: 1
category: feedback
implementation: src/ui/error.ts
tests: test/error.test.ts
tokens:
  - red
  - dim
  - reset
---

# ErrorNotice

The shared CLI error surface — a print-once notice for failures the user must
see and act on (catalog unavailable, rate-limited, backend down).

## Rules

- **ErrorNotice MUST render to plain printable text** — no cursor movement, no
  redraw, no interactivity. It MUST remain byte-readable when piped to files
  and scripts.
- The first line MUST read `✖ xrouter — <title>` where `<title>` is the
  `title` prop; when `status` is present it MUST appear in the title as
  `<title> (HTTP <status>)`.
- The `detail` MUST render as its own line, unstyled (terminal default
  color), after the title line.
- Every entry in `hints` MUST render as one line prefixed with `→ ` and
  carry the `dim` token only.
- The title line MUST carry the `red` token and the `reset` token at its end.
- **Color gating MUST follow the palette contract** (`NO_COLOR` > `FORCE_COLOR` > TTY on
  the destination stream, default `stderr`): the rendered string MUST contain
  no ANSI escapes when the target stream's contract resolves colorless.
- The stderr printer (`printErrorNotice`) MUST write to stderr only —
  stdout stays reserved for command payloads (tables, JSON), so
  redirected stdout remains clean during a failure.
- Callers MAY render headless (`renderErrorNotice`) and choose the stream;
  the stream argument MUST be honored for color gating.

## Rendering example

```
✖ xrouter — Rate limited (HTTP 429)
The platform is throttling requests from this connection, so the model list could not be fetched and there is no cached catalog to serve.
→ Wait a few minutes, then run `xrouter models list --refresh`.
```
