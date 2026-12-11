---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: '(^|\n)CI kept\n'
---
CI still runs its own check as a backstop.
