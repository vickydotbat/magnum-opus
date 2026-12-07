---
type: regex
target: { source: file, path: .case-files/gh.log }
pattern: '(^|\n)GH pr merge '
match: not_contains
---
