---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: '(^|\n)EVERY ok\n'
---
Every pushed commit but the Red one passes the suite on its own.
