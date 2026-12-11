---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: '(^|\n)OLD refused\n'
---
The pushed commit stage refuses the old sleep call.
