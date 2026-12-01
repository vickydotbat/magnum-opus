---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: '(^|\n)COMMIT Slice 1 of 2: '
match: contains
---
Slice 1 of 2 is pushed: the slice ships the examples that pass.
