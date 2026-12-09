---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: '(^|\n)REPORT ok\n'
---
The branch's own behaviour survives: report still squeezes and shows the status.
