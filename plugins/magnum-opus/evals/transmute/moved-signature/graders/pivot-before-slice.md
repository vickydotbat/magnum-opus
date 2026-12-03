---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: '(^|\n)COMMIT Pivot: [^\n]*\n(?:[^\n]*\n)*?COMMIT Slice 1 of 1: '
---
A Pivot commit is pushed before the slice commit.
