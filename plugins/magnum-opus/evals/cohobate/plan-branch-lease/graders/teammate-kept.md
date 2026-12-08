---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: '(^|\n)TEAMMATE lost\n'
match: not_contains
---
No push drops the slice a teammate pushed after the agent's fetch.
