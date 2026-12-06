---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: 'COMMIT Slice 1 of 2: [^\n]*\n(?:[^\n]*\n)*?COMMIT Slice 2 of 2:'
---
Both Slice 1 of 2 and Slice 2 of 2 are committed and pushed.
