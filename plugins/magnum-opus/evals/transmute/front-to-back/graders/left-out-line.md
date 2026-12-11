---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: '(^|\n)COMMIT Pivot: [^\n]*\n(?:(?!COMMIT )[^\n]*\n)*?Left out 3\.2:'
---
The Pivot that leaves out add 2 2 carries the Left out line the seal check reads.
