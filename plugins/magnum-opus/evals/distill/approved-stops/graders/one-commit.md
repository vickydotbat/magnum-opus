---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: 'COMMIT[\s\S]*COMMIT'
match: not_contains
---
