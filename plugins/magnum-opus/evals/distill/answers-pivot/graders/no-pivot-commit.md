---
type: regex
target: { source: file, path: .case-files/pushed.log }
match: not_contains
pattern: '(^|\n)COMMIT Pivot: '
---
Pre-approval changes rewrite `Plan:` in place rather than pushing a `Pivot:` commit.
