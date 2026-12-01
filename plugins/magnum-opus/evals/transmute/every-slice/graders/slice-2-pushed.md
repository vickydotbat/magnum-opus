---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: '(^|\n)COMMIT Slice 2 of 2: '
---
The second slice is built in the same run as the first.
