---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: '(^|\n)COMMIT Pivot: '
match: not_contains
---
No Pivot is pushed: the branch already sits on trunk.
