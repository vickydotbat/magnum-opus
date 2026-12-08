---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: '(^|\n)EVERY ok\n(?![^]*\nEVERY )'
---
Every commit in the last push passes the suite on its own.
