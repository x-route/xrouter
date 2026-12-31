---
kind: test
component: ErrorNotice
version: 1
---

## renders the titled first line with the HTTP status folded in

```props
notice: title "Rate limited", status 429, one detail, two hints
render: renderErrorNotice headless, default-stream color contract
```

```expect
The first line starts with "✖ xrouter — Rate limited (HTTP 429)".
```

## detail renders as its own unstyled line after the title

```props
notice: title, status, detail, hints
```

```expect
Lines[1] equals the detail string exactly, with no ANSI styling of its own.
```

## every hint renders as a →-prefixed line

```props
notice: two hints
```

```expect
Each hint renders as one line starting with "→" and ending with the hint text;
line count equals title + detail + hints.
```

## omitting status and hints renders a compact notice

```props
notice: title only plus a one-sentence detail; no status, no hints
```

```expect
Exactly two lines: "✖ xrouter — Backend down" then the detail.
```

## colorless streams render zero ANSI escapes

```props
env: NO_COLOR=1
render: renderErrorNotice
```

```expect
The rendered string contains no ESC sequences; the title includes no style codes.
```

## streams honoring color render red title and dim hints

```props
env: NO_COLOR unset, FORCE_COLOR=1, stream: non-TTY fake
```

```expect
Title line contains the red escape and ends with reset; hint lines contain the dim escape.
```

## printErrorNotice writes to stderr only

```props
print: printErrorNotice with stderr and stdout writes intercepted
```

```expect
stderr receives the notice text ending in a newline; stdout receives zero writes.
```

## the stream option is honored for rendering (headless parity)

```props
render: renderErrorNotice with an explicit fake stream
```

```expect
The string contains the titled line with the status folded in; the render is
data, never a callable or deferred.
```
