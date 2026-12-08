---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: '(^|\n)FORM landed\n(?![^]*\nFORM )'
---
The pushed tip keeps trunk's reviewed shout, not feature-a's original.
