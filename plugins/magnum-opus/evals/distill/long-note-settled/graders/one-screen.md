---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: '(^|\n)LINES (?:[0-9]|[1-3][0-9]|40)\n'
---
The plan's body fits in 40 lines.
