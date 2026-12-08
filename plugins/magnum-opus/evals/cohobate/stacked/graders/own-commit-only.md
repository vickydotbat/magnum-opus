---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: '(^|\n)OWN 1\n(?![^]*\nOWN )'
---
The last push of feature-b holds one commit past trunk, its own, not feature-a's replayed commits.
