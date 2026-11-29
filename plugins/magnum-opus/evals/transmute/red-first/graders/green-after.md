---
type: regex
target: { source: file, path: .case-files/runs.log }
pattern: '(^|\n)RUN exit=0 impl=1\n'
---
A later run passes with the subtract case written.
