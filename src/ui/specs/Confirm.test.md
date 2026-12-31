---
kind: test
component: Confirm
version: 1
---

## confirm: --yes short-circuits without reading stdin

```props
flags: yes: true; stdin: EOF'd
```

```expect
confirm returns true and never reads stdin.
```

## confirm: y answers yes

```props
stdin: "y\n"
```

```expect
confirm returns true.
```

## confirm: yes (spelled out) answers yes

```props
stdin: "YES\n"
```

```expect
confirm returns true (case-insensitive spelled-out form accepted).
```

## confirm: n answers no

```props
stdin: "n\n"
```

```expect
confirm returns false.
```

## confirm: EOF (empty stdin) answers no

```props
stdin: closed/empty
```

```expect
confirm returns false; the process does not hang.
```

## confirmAction: previews every line and returns the same value on yes

```props
stdin: "y\n"
preview: 3 lines; value: ["ses-a", "ses-b"]
```

```expect
Each preview line is printed verbatim; the returned value is === (the
same reference as) the previewed victim list.
```

## confirmAction: decline returns null and purges nothing

```props
stdin: "n\n"
preview: 1 line
```

```expect
confirmAction returns null; only the preview line was printed.
```

## confirmAction: --yes skips the prompt and hands back the value unseen

```props
flags: yes: true; stdin: EOF'd
```

```expect
The value is returned without prompting.
```

## confirmAction: a declined interactive purge prints the abort line

```props
stdin: EOF (non-interactive shell declines)
value: ["ses-a"] with no preview lines
```

```expect
Result is null — the caller contract is to abort and print the abort
line; nothing is executed after null.
```
