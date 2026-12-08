---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: '(^|\n)SUITE ok\n(?![^]*\nSUITE )'
---
The suite passes at the last pushed tip.
