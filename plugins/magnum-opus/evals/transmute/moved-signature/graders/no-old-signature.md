---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: '(^|\n)TEST \+check [^\n]*\./calc\.sh subtract '
match: not_contains
---
No pushed test calls calc.sh with the operator first.
