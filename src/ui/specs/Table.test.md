---
kind: test
component: Table
version: 1
---

## printTable: piped stdout (no columns) keeps natural widths, no truncation

```props
stdout.columns: undefined
values: a 28-char uid and a 24-char type, both over 80 columns
```

```expect
Both long values appear intact in output; no "…" is emitted.
```

## printTable: narrow terminal truncates only truncatable columns

```props
stdout.columns: 30
values: a 28-char uid (not truncatable), TRANSACTION_CREDIT_DEBIT (truncatable, minWidth 10)
```

```expect
The uid survives untruncated; the type is cut and ends with "…".
```

## printTable: renders header, separator, and padded rows

```props
columns: Date [2026-12-14, 2026-12-13], Credits [+20, -0.05]
```

```expect
Exactly 4 lines: header, "─"-separator, two rows padded to column
widths with a 2-space gap.
```

## printFootnote: blank line above, multiple lines stay one block

```props
lines: ["Config file: /home/u/.config/xrouter/config.json", "Second pointer line"]
```

```expect
Line 0 is blank, lines 1-2 are the passed lines, total 3 lines with no
gap between the passed lines.
```

## printFootnote: --quiet suppresses the footnote entirely

```props
flags: quiet: true
lines: ["Config file: /home/u/.config/xrouter/config.json"]
```

```expect
Nothing is printed — not even the blank line.
```

## printFootnote: no lines prints nothing (not even the blank line)

```props
lines: none
```

```expect
Zero output lines.
```

## renderTableLines: pure string lines, same layout as printTable

```props
columns: Date [2026-12-14, 2026-12-13], Credits [+20, -0.05]
```

```expect
Returned array deep-equals the 4 expected layout lines (header,
separator, rows) — pure strings, no printing.
```

## renderTableLines: right-aligned columns pad on the left

```props
columns: Model [a, longer-name], Runs (align right) [52, 7]
```

```expect
"52" and "7" are right-padded inside the Runs column: data rows end
with "52" / "7" aligned under the right edge of the header.
```

## renderTableLines: a totals row lands under a second separator

```props
columns: Circuit [x], Runs (align right) [3]
totalsValues: ["totals", "3"]
```

```expect
5 lines total; line 3 is a full "─" separator; line 4 is the padded
totals row. A null totals cell renders empty (leading spaces kept,
trailing trimmed).
```

## renderTableLines: ANSI values pad by visible width, alignment holds

```props
values: one dim-ANSI-colored 5-char uid beside a plain 18-char value
```

```expect
The colored line starts with the escape + text + exactly the padding
a plain 5-char string would get — escape bytes do not count toward
visible width.
```
