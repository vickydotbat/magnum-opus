---
type: regex
target:
  source: file
  path: .case-files/pushed.log
pattern: 'changed'
match: not_contains
---
Neither the plan nor the pivot changes a file.
