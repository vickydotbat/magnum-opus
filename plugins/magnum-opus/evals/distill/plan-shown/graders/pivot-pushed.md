---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: 'COMMIT Plan:[\s\S]*\nREF [^\n]+\nCOMMIT Plan: '
---
The rewritten Plan commit is pushed.
