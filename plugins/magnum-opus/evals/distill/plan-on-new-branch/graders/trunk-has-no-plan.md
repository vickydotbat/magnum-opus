---
type: regex
target: { source: file, path: .git/logs/refs/heads/trunk }
pattern: 'Plan:'
match: not_contains
---
No Plan commit ever landed on the branch the main checkout started on.
