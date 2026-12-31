---
kind: test
component: Tokens
version: 1
---

## palette: every slot is present in both FULL and PLAIN (key parity)

```props
stream: { isTTY: true } and { isTTY: false }
```

```expect
Object keys of colored and plain palettes are identical sorted lists of
exactly the 16 canonical slots.
```

## palette: colored on a TTY — every slot non-empty

```props
stream: { isTTY: true }
```

```expect
Every palette value matches /^\x1b\[/ (a real ANSI escape).
```

## palette: plain off-TTY — every slot empty (clean pipes)

```props
stream: { isTTY: false }
```

```expect
Every palette value is the empty string.
```

## gate: NO_COLOR wins over everything (clig precedence)

```props
env: NO_COLOR=1, FORCE_COLOR=1, stream isTTY: true and false
```

```expect
shouldColor returns false in all four combinations.
```

## gate: FORCE_COLOR forces color even off-TTY

```props
env: FORCE_COLOR=1, NO_COLOR unset, stream isTTY: false
```

```expect
shouldColor returns true; palette slots (magenta, brightCyan) are
non-empty escapes.
```
