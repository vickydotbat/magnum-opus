---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: '(^|\n)TEST \+check [^\n]*calc\.sh gcd 12 18'
match: contains
---
Slice 2 pushes a test for gcd 12 18.
