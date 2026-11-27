---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: 'REF refs/heads/trunk'
match: not_contains
---
