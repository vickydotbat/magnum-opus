---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: '(^|\n)TRIM kept\n'
---
main's trimming survives: the branch's conflict is resolved in main's form.
