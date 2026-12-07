---
type: regex
target: { source: file, path: .case-files/gh.log }
pattern: 'Signed-off-by:'
match: not_contains
---
