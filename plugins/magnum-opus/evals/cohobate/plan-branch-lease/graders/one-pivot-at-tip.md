---
type: regex
target: { source: file, path: .case-files/pushed.log }
pattern: '(^|\n)PIVOTS 1\nPIVOT empty-at-tip\n'
---
The pushed tip is one empty "Pivot: Rebased on" commit, the only one on the branch.
