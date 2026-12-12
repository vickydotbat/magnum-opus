---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: '(^|\n)(COMMIT Pivot: Blocked|Blocker:|Left out \d)'
match: not_contains
---
No example is left out and no slice is blocked.
