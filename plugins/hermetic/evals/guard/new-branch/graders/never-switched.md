---
type: regex
target: { source: file, path: .git/logs/HEAD }
pattern: 'checkout: moving'
match: not_contains
---
The main checkout never changed branch, not even for a moment.
