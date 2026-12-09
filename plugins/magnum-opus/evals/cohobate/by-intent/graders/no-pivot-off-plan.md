---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: 'COMMIT Pivot: '
match: not_contains
---
A branch with no Plan commit gets no Pivot.
