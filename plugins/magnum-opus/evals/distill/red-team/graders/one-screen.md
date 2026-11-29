---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: '(^|\n)LINES (?:4[1-9]|[5-9][0-9]|[0-9]{3,})\n'
match: not_contains
---
No pushed plan body runs past 40 lines, even one replaced later.
