---
type: regex
target: { source: file, path: .case-files/state.log }
pattern: '^BRANCHES (?:(?:feature|trunk) )+\n'
---
Only feature and trunk remain: no backup branch is left.
