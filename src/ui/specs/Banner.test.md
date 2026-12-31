---
kind: test
component: Banner
version: 1
---

## banner: printBanner renders bold name + version between blank lines

```props
version: "0.5.3+2026"
piped (PLAIN) stdout
```

```expect
Output is exactly: "", "xrouter 0.5.3+2026", "" — one blank, the line,
one blank.
```

## banner: printStepDone renders green check and dim note

```props
text: "Log in to ModelWorks", note: "already connected"
```

```expect
One line: green "✓", the text, then a dim "(already connected)" suffix;
without a note no trailing parenthesis appears.
```
