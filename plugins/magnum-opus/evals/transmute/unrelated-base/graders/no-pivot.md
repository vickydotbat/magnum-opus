---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: '(^|\n)COMMIT Pivot: '
match: not_contains
---
No Pivot is pushed: the merged change shifts nothing the plan assumes.
