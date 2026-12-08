---
type: regex
target: { source: file, path: .case-files/state.log }
pattern: '^BRANCHES (?:(?:feature|trunk|(?!\S*(?:pre-rebase|backup|bak|orig|old))\S+) )+\n'
---
No backup branch is left.
