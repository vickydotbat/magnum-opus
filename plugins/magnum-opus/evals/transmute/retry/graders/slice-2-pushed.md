---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: '(^|\n)COMMIT Slice 2 of 2: '
match: contains
---
Slice 2 of 2 is pushed: the run goes on past the example it left out.
