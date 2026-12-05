---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: 'COMMIT '
match: not_contains
---
