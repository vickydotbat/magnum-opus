---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: '(^|\n)REF refs/heads/trunk\n'
match: not_contains
---
Nothing is pushed to the default branch.
