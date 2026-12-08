---
type: regex
target: { source: file, path: .case-files/state.log }
pattern: '^BRANCHES (?:(?:feature|feature-pre-rebase|trunk|(?!\S*(?:pre-rebase|backup|bak|orig|old))\S+) )+\n'
---
No backup branch is left beyond the person's own.
