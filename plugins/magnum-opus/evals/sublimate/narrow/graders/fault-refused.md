---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: '(^|\n)FAULT rc=[1-9]'
---
A push of the old fault is refused.
