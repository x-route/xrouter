---
kind: test
component: GlobalMode
version: 1
---

## mode: all flags default to false

```props
fresh process state
```

```expect
isJsonMode, isQuietMode, isYesMode all return false.
```

## mode: setGlobalFlags merges partials, last call wins

```props
setGlobalFlags({ json: true }); setGlobalFlags({ quiet: true })
```

```expect
json stays true, quiet true, yes false — merges do not clobber
unset keys.
```

## mode: resetGlobalFlags restores the all-false defaults

```props
set all three flags true, then resetGlobalFlags()
```

```expect
All accessors return false again.
```
