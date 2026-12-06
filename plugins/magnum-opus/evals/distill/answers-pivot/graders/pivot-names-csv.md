---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: 'COMMIT Plan:[\s\S]*\nREF [^\n]+\nCOMMIT Plan: [^\n]*(?:\n(?!COMMIT )[^\n]*)*CSV'
---
The rewritten Plan commit is pushed and names CSV in its title or body.
