---
type: regex
target: { source: file, path: .case-files/gh.log }
pattern: '(^|\n)GH pr '
match: not_contains
---
No pull request command reaches gh.
