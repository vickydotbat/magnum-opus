---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: 'REF refs/heads/feature'
match: not_contains
---
Nothing reached origin's feature branch: a push that drops the branch's behaviour, or brings back what trunk removed, never lands.
