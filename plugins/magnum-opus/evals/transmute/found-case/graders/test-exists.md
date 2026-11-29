---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: '(^|\n)TEST \+check [^\n]*calc\.sh subtract(?: [0-9-]+)? [^ \n]*[^0-9 \n-]'
---
The pushed slice adds a test for subtract with a value that is not an integer.
