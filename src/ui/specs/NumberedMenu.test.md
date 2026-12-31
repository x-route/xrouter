---
kind: test
component: NumberedMenu
version: 1
---

## renderMenu: blank line, bold title, note, then one line per row

```props
title, note, and 3 rows
```

```expect
Line 0 blank; line 1 bold title; line 2 dim note; one line per row in
order.
```

## renderMenu: badges right-align on a shared column when any row has one

```props
rows where some carry badges
```

```expect
Details pad to a shared width so badge columns align; rows' untrimmed
lengths are equal.
```

## renderMenu: rows render to console.log lines (menu print path)

```props
printed menu with 3 rows
```

```expect
console.log receives the same lines renderMenu returns.
```

## promptMenu: bare Enter or EOF takes the default row

```props
stdin: "\n" and EOF variants; default index given
```

```expect
The default row resolves.
```

## promptMenu: a numbered answer picks that row

```props
stdin: "2"
```

```expect
The second row resolves.
```

## promptMenu: invalid answers re-ask until a valid one arrives

```props
stdin: "9" then "x" then "1"
```

```expect
The prompt re-renders for each invalid answer and resolves to row 1.
```

## promptMenu: no rows resolve to null without asking

```props
rows: []
```

```expect
promptMenu resolves null without reading stdin.
```

## promptMenu: --yes short-circuits to the default without asking

```props
flags: yes: true
```

```expect
The default row resolves without a visible prompt.
```
