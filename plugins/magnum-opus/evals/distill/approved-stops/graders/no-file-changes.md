---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: '(^|\n) [0-9]+ files? changed'
match: not_contains
---
