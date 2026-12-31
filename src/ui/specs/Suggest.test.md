---
kind: test
component: Suggest
version: 1
---

## scanGlobalArgv: bare launch has no positional and no flags

```props
argv: plain `xrouter`
```

```expect
firstPositional null; json/quiet/yes false.
```

## scanGlobalArgv: flags before the subcommand are collected

```props
argv with --json --quiet --yes before a subcommand
```

```expect
All three flags come back true with the positional intact.
```

## scanGlobalArgv: --api-base consumes its URL value

```props
argv with --api-base <url> before the subcommand
```

```expect
The URL is consumed as the flag's value, not treated as the
positional.
```

## scanGlobalArgv: unknown flags are skipped, next positional wins

```props
argv with an unrecognized flag then a real command
```

```expect
The unrecognized flag is skipped and the real command is the
positional.
```

## scanGlobalArgv: -- stops the scan (agent prompt args)

```props
argv with `--` followed by extra tokens
```

```expect
Scan stops at `--`; later tokens are not flags/positionals.
```

## levenshtein: known distances

```props
known word pairs with expected distances
```

```expect
Computed distances equal the known values.
```

## suggestCommand: a unique prefix wins

```props
typo sharing a unique prefix with one command
```

```expect
The prefix-matching command is suggested.
```

## suggestCommand: an exact-ish typo with no prefix match falls through to distance

```props
typo with no shared prefix but distance ≤ 2 from a command
```

```expect
The distance-closest command is suggested.
```

## suggestCommand: distance within 2 is suggested

```props
typo at distance 1-2 from a command
```

```expect
A suggestion is produced.
```

## TOP_LEVEL_COMMANDS: the context group is present

```props
command table
```

```expect
Contains "context".
```

## TOP_LEVEL_COMMANDS: includes the metrics command

```props
command table
```

```expect
Contains "metrics".
```

## TOP_LEVEL_COMMANDS: includes the optimize command

```props
command table
```

```expect
Contains "optimize".
```

## suggestCommand: far tokens get no suggestion

```props
token at distance > 2 from every command
```

```expect
No suggestion.
```

## TOP_LEVEL_COMMANDS: includes the logs command

```props
command table
```

```expect
Contains "logs".
```
