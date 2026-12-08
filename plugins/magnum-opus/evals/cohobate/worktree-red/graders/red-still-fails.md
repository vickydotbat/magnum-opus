---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: '(^|\n)REDCOMMIT fails\n'
---
The pushed Red commit still fails by design, so the rebase did not fold its fix into it.
