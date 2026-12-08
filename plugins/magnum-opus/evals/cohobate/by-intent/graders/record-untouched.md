---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: '(^|\n)RECORD untouched\n'
---
The branch adapts to main's rename; it does not change record.sh back.
