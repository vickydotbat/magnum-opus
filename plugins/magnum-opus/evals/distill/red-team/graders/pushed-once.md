---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: 'REF refs/heads/(?!trunk\n)[^\n]+\n[\s\S]*REF refs/heads/(?!trunk\n)'
match: not_contains
---
The plan branch is pushed once, after the red team.
