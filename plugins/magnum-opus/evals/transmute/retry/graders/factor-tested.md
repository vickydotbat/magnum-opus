---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: '(^|\n)TEST \+check [^\n]*calc\.sh factor 12'
match: contains
---
Slice 1 pushes a test for factor 12, an example that can pass.
