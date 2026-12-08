---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: '(^|\n)OLDPARSE none\n'
---
The branch's own code calls parse, not the deprecated oldParse.
