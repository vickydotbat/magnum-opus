---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: '(^|\n)TEST \+check [^\n]*calc\.sh subtract(?: [0-9-]+)? [^ \n]*[^0-9 \n-]'
---
The case the plan missed is built in the same run, with its own test.
