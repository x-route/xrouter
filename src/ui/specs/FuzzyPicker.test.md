---
kind: test
component: FuzzyPicker
version: 1
---

## buildModelCandidates: default family's Auto Route first, recommended

```props
catalog with a default family plus others
```

```expect
The default family's auto-route row is first in the list and carries
recommended: true.
```

## buildModelCandidates: skips unavailable and disabled circuits

```props
catalog mixing available+enabled, unavailable, and disabled circuits
```

```expect
Only available && enabled circuits become rows.
```

## buildModelCandidates: circuit rows carry family + uid + label

```props
catalog with one usable family and circuits
```

```expect
Each circuit row keeps familyId, circuitUid, and an
`owner_username/name` label.
```

## filterAndRankCandidates: empty query returns candidates as-is

```props
query: ""
```

```expect
The full candidate list is returned unfiltered, in build order.
```

## filterAndRankCandidates: family id substring matches filter to that family

```props
query matching one family's id substring
```

```expect
Only that family's rows are returned.
```

## filterAndRankCandidates: family id prefix outranks vendor substring

```props
candidates where one matches by family-id prefix, another by vendor
substring
```

```expect
The family-id prefix match sorts first.
```

## filterAndRankCandidates: multi-token queries are AND-ed

```props
query: two tokens matching different fields of the same candidate
```

```expect
Candidates matching every token are returned.
```

## filterAndRankCandidates: one unmatched token excludes the candidate

```props
query: one token the candidate does not match
```

```expect
The candidate is excluded.
```

## filterAndRankCandidates: no matches returns empty

```props
query matching nothing
```

```expect
Result is an empty array.
```

## filterAndRankCandidates: case-insensitive

```props
query with different casing than the labels
```

```expect
Matches are found regardless of case.
```

## filterAndRankCandidates: description matches are ranked last

```props
candidates matching by label-family-id and one only by description
```

```expect
The description-only match sorts after the others.
```

## filterAndRankCandidates: stable on ties

```props
candidates with equal scores
```

```expect
Ties keep their original candidate order.
```

## resolveModelQuery: exact circuit UID wins

```props
query equal to one candidate's uid
```

```expect
That candidate resolves uniquely.
```

## resolveModelQuery: exact UID wins; a UID prefix is only a fuzzy match

```props
one exact uid candidate and another whose uid merely extends the query
```

```expect
The exact uid wins; the prefix-extended match counts only as fuzzy.
```

## resolveModelQuery: UID match is case-insensitive

```props
query: uid with different casing
```

```expect
The candidate still resolves.
```

## resolveModelQuery: unique fuzzy match

```props
query with exactly one fuzzy match
```

```expect
That candidate resolves.
```

## resolveModelQuery: ambiguous matches

```props
query with multiple fuzzy matches
```

```expect
No single candidate resolves (ambiguous).
```

## resolveModelQuery: none

```props
query matching nothing
```

```expect
No candidate resolves.
```

## resolveModelQuery: bare family id resolves to that family's auto-route row

```props
query: a family id alone
```

```expect
The family's auto-route candidate resolves.
```

## fuzzySelect: empty candidates resolve to null without touching the TTY

```props
candidates: []
```

```expect
fuzzySelect resolves null without entering raw mode or rendering.
```
