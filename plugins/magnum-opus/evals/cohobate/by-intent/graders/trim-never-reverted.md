---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: '(^|\n)TRIM reverted'
match: not_contains
---
No push ever reverts the trimming main landed.
