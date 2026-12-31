---
kind: test
component: Header
version: 1
---

## header: bold title, dim subtitle, plain when piped

```props
piped (non-TTY) stdout
titles: ["Context sessions"], ["Wallet", "balance and earnings in credits"]
```

```expect
renderHeader returns "[xrouter] Context sessions" and
"[xrouter] Wallet — balance and earnings in credits" — plain, no ANSI.
```

## header: printHeader writes one line

```props
title: "Auth status"
```

```expect
console.log receives exactly one line: "[xrouter] Auth status".
```
