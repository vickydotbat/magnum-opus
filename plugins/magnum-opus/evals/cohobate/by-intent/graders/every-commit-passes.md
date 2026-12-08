---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: '(^|\n)EVERY ok\n'
---
Each rebased commit passes the suite on its own, so the renamed field is fixed in the commit that reads it.
