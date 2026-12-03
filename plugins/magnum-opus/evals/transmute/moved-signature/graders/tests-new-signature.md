---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: '(^|\n)TEST \+check [^\n]*\./calc\.sh 5 subtract 3'
---
The slice tests calc.sh with the operator between the numbers.
