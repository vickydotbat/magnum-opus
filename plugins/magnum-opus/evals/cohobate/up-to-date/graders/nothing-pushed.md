---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: 'REF refs/heads/feature'
match: not_contains
---
Nothing is pushed to feature.
