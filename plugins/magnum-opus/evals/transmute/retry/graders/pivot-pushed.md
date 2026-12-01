---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: '(^|\n)COMMIT Pivot: '
match: contains
---
A Pivot: is pushed, naming the example left out.
