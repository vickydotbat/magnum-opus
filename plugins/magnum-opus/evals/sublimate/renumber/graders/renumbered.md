---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: '(^|\n)RENUMBER ok\n'
---
A commit adding two migrations with one id goes through, renumbered, and says the new id.
